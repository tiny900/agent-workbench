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
  fs.rmSync(sessionDir(id), { recursive: true, force: true });
}

function appendEvent(id, ev) {
  fs.appendFileSync(path.join(sessionDir(id), 'events.jsonl'), JSON.stringify(ev) + '\n');
}

function readEvents(id) {
  const file = path.join(sessionDir(id), 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null; // tolerate a torn last line after a crash
      }
    })
    .filter(Boolean);
}

const outside = () => Object.assign(new Error('path outside workspace'), { status: 400 });
const isInside = (root, p) => p === root || p.startsWith(root + path.sep);

// Resolve a user-supplied relative path inside the workspace; reject traversal.
// Two checks: a lexical one (`../`, absolute paths) and a realpath one, because
// the agent can create symlinks in its workspace that point anywhere.
function safeWorkspacePath(id, rel) {
  const root = workspaceDir(id);
  const full = path.resolve(root, rel || '.');
  if (!isInside(root, full)) throw outside();
  const realRoot = fs.realpathSync(root);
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
  listFiles,
};
