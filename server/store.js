// File-based persistence: one directory per session under DATA_DIR/sessions/<id>
//   session.json   - metadata + turns (small, rewritten atomically)
//   events.jsonl   - append-only log of normalized agent events
//   workspace/     - the agent's working directory (uploads + outputs)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const ID_RE = /^[a-f0-9-]{36}$/;

function sessionDir(id) {
  if (!ID_RE.test(id)) throw Object.assign(new Error('invalid session id'), { status: 400 });
  return path.join(SESSIONS_DIR, id);
}

function workspaceDir(id) {
  return path.join(sessionDir(id), 'workspace');
}

function writeJsonAtomic(file, obj) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function loadSession(id) {
  const file = path.join(sessionDir(id), 'session.json');
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function saveSession(s) {
  s.updatedAt = new Date().toISOString();
  writeJsonAtomic(path.join(sessionDir(s.id), 'session.json'), s);
  return s;
}

function createSession(title) {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  fs.mkdirSync(path.join(sessionDir(id), 'workspace'), { recursive: true });
  return saveSession({
    id,
    title: title || 'New session',
    createdAt: now,
    updatedAt: now,
    agentThreadId: null, // Codex thread id from `thread.started`; used for `codex exec resume`
    turns: [],
  });
}

function listSessions() {
  return fs
    .readdirSync(SESSIONS_DIR)
    .filter((d) => ID_RE.test(d))
    .map((d) => loadSession(d))
    .filter(Boolean)
    .map((s) => {
      const last = s.turns[s.turns.length - 1];
      return {
        id: s.id,
        title: s.title,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        turnCount: s.turns.length,
        status: last ? last.status : 'idle',
      };
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function deleteSession(id) {
  seqCache.delete(id);
  fs.rmSync(sessionDir(id), { recursive: true, force: true });
}

// Every logged event gets seq = its 1-based line number in events.jsonl, so the
// SSE stream can resume exactly after the last event a client received.
const seqCache = new Map(); // sessionId -> last seq written

function rawLines(id) {
  const file = path.join(sessionDir(id), 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
}

function appendEvent(id, ev) {
  if (!seqCache.has(id)) seqCache.set(id, rawLines(id).length);
  const seq = seqCache.get(id) + 1;
  ev.seq = seq; // mutates: the same object is then broadcast with its seq
  fs.appendFileSync(path.join(sessionDir(id), 'events.jsonl'), JSON.stringify(ev) + '\n');
  seqCache.set(id, seq);
  return ev;
}

function readEvents(id, afterSeq = 0) {
  return rawLines(id)
    .map((l, i) => {
      try {
        const ev = JSON.parse(l);
        ev.seq = ev.seq || i + 1; // events logged before seq existed
        return ev;
      } catch {
        return null; // tolerate a torn line after a crash (it still counts as a seq)
      }
    })
    .filter((ev) => ev && ev.seq > afterSeq);
}

const outside = () => Object.assign(new Error('path outside workspace'), { status: 400 });
const isInside = (root, p) => p === root || p.startsWith(root + path.sep);

// Resolved once at boot, before any agent runs: the boundary never comes from a
// path the agent could have replaced later.
const REAL_SESSIONS_DIR = fs.realpathSync(SESSIONS_DIR);

// The expected real location of a workspace. The session dir and workspace dir
// must be real directories (not symlinks) that resolve exactly there; otherwise
// the agent has swapped them and the boundary would move with the link.
function trustedRoot(id) {
  const expected = path.join(REAL_SESSIONS_DIR, id, 'workspace');
  for (const p of [sessionDir(id), workspaceDir(id)]) {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      throw Object.assign(new Error('workspace not found'), { status: 404 });
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw Object.assign(new Error('workspace root is not trusted'), { status: 400 });
  }
  if (fs.realpathSync(workspaceDir(id)) !== expected) throw Object.assign(new Error('workspace root is not trusted'), { status: 400 });
  return expected;
}

// Where an open fd really points (Linux /proc). Fails closed: if the location
// cannot be confirmed, the read/write is refused. The only escape hatch is an
// explicit opt-in for local development on systems without /proc.
const ALLOW_UNVERIFIED_FS = process.env.WORKBENCH_ALLOW_UNVERIFIED_FS === '1';
function fdRealPath(fd) {
  try {
    return fs.readlinkSync(`/proc/self/fd/${fd}`);
  } catch (e) {
    if (ALLOW_UNVERIFIED_FS) return null;
    throw Object.assign(new Error('cannot verify file location; refusing access'), { status: 500, cause: e });
  }
}

// Open a workspace file and verify the *opened object* is inside the workspace.
// Checking a path and then opening it by path is racy (the agent can swap a
// parent directory in between); checking the fd we will actually read/write is not.
// Returns { fd, stat }. Caller owns the fd.
function openInWorkspace(id, rel, flags) {
  const full = safeWorkspacePath(id, rel);
  const realRoot = trustedRoot(id);
  let fd;
  try {
    fd = fs.openSync(full, flags | fs.constants.O_NOFOLLOW);
  } catch (e) {
    if (e.code === 'ENOENT') throw Object.assign(new Error('file not found'), { status: 404 });
    if (e.code === 'ELOOP') throw outside(); // last component became a symlink
    throw e;
  }
  try {
    const real = fdRealPath(fd);
    if (real === null ? !ALLOW_UNVERIFIED_FS : !isInside(realRoot, real)) throw outside();
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw Object.assign(new Error('file not found'), { status: 404 });
    return { fd, stat };
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

// Resolve a user-supplied relative path inside the workspace; reject traversal.
// Two checks: a lexical one (`../`, absolute paths) and a realpath one, because
// the agent can create symlinks in its workspace that point anywhere. This is a
// pre-check only: actual reads/writes go through openInWorkspace's fd check.
function safeWorkspacePath(id, rel) {
  const root = workspaceDir(id);
  const full = path.resolve(root, rel || '.');
  if (!isInside(root, full)) throw outside();
  const realRoot = trustedRoot(id);
  // The target may not exist yet (e.g. uploads/ before the first upload):
  // resolve its deepest existing ancestor instead.
  // lstat (not exists) so a dangling symlink counts as present and fails realpath.
  const present = (p) => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  let probe = full;
  while (probe !== root && !present(probe)) probe = path.dirname(probe);
  let real;
  try {
    real = fs.realpathSync(probe);
  } catch {
    throw outside(); // dangling symlink
  }
  if (!isInside(realRoot, real)) throw outside();
  return full;
}

function listFiles(id) {
  const root = workspaceDir(id);
  try {
    trustedRoot(id); // never walk a workspace that was replaced by a symlink
  } catch (e) {
    if (e.status === 404) return [];
    throw e;
  }
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', '__pycache__', '.venv'].includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const st = fs.statSync(full);
        out.push({ path: rel, size: st.size, mtime: st.mtime.toISOString() });
      }
      if (out.length > 2000) return;
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

module.exports = {
  DATA_DIR,
  loadSession,
  saveSession,
  createSession,
  listSessions,
  deleteSession,
  appendEvent,
  readEvents,
  workspaceDir,
  safeWorkspacePath,
  openInWorkspace,
  trustedRoot,
  listFiles,
};
