const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const store = require('./store');
const runner = require('./runner');

const PORT = Number(process.env.PORT || 8080);
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, '..', 'public'), { setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));

const wrap = (fn) => (req, res) => {
  try {
    const r = fn(req, res);
    if (r && r.catch) r.catch((e) => fail(res, e));
  } catch (e) {
    fail(res, e);
  }
};
function fail(res, e) {
  if (res.headersSent) return res.end();
  res.status(e.status || 500).json({ error: e.message });
}
function mustSession(id) {
  const s = store.loadSession(id);
  if (!s) throw Object.assign(new Error('session not found'), { status: 404 });
  return s;
}

app.get('/api/health', (req, res) => {
  execFile(process.env.AGENT_BIN || 'codex', ['--version'], { timeout: 15000 }, (err, stdout) => {
    res.json({
      ok: !err,
      cli: err ? null : stdout.trim(),
      cliError: err ? err.message : null,
      model: process.env.MODEL_NAME || null,
      apiConfigured: !!(process.env.MODEL_API_BASE_URL && process.env.MODEL_API_KEY),
      running: runner.runningCount(),
    });
  });
});

app.get('/api/sessions', wrap((req, res) => {
  res.json(store.listSessions().map((s) => ({ ...s, status: runner.isRunning(s.id) ? 'running' : s.status })));
}));

app.post('/api/sessions', wrap((req, res) => {
  res.status(201).json(store.createSession((req.body && req.body.title) || ''));
}));

app.get('/api/sessions/:id', wrap((req, res) => {
  const s = mustSession(req.params.id);
  res.json({ ...s, running: runner.isRunning(s.id), events: store.readEvents(s.id) });
}));

app.patch('/api/sessions/:id', wrap((req, res) => {
  const s = mustSession(req.params.id);
  if (typeof req.body.title === 'string' && req.body.title.trim()) s.title = req.body.title.trim().slice(0, 100);
  res.json(store.saveSession(s));
}));

app.delete('/api/sessions/:id', wrap((req, res) => {
  mustSession(req.params.id);
  runner.cancel(req.params.id);
  store.deleteSession(req.params.id);
  res.status(204).end();
}));

app.post('/api/sessions/:id/messages', wrap((req, res) => {
  const text = String((req.body && req.body.text) || '').trim();
  if (!text) throw Object.assign(new Error('message is empty'), { status: 400 });
  res.status(202).json(runner.startTurn(req.params.id, text));
}));

app.post('/api/sessions/:id/cancel', wrap((req, res) => {
  mustSession(req.params.id);
  res.json({ cancelled: runner.cancel(req.params.id) });
}));

// Server-sent events: live agent events for one session.
// Server-sent events: live agent events for one session, with replay.
// A client passes the last seq it has (?after=N, or the browser's automatic
// Last-Event-ID on reconnect); we subscribe first, then replay everything logged
// after N from events.jsonl, then continue live — de-duplicated by seq, so events
// emitted between the history fetch and the subscription (or during a dropped
// connection) are neither lost nor shown twice.
app.get('/api/sessions/:id/stream', wrap((req, res) => {
  mustSession(req.params.id);
  const after = Math.max(Number(req.query.after) || 0, Number(req.get('Last-Event-ID')) || 0);
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  let lastSent = after;
  let replaying = true;
  const queued = [];
  const write = (ev) => {
    if (ev.seq) {
      if (ev.seq <= lastSent) return; // already delivered (replay/live overlap)
      lastSent = ev.seq;
      res.write(`id: ${ev.seq}\n`);
    }
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
  };
  const onEvent = (ev) => (replaying ? queued.push(ev) : write(ev));
  const key = 'event:' + req.params.id;
  runner.bus.on(key, onEvent); // subscribe before reading the log: nothing can fall in between
  for (const ev of store.readEvents(req.params.id, after)) write(ev);
  replaying = false;
  for (const ev of queued) write(ev);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => {
    clearInterval(ping);
    runner.bus.off(key, onEvent);
  });
}));

// ---- workspace files ----
// Every read and write goes through store.openInWorkspace(): open first, then
// verify where the fd really points, then use only that fd (no check-then-open race).
const { O_RDONLY, O_WRONLY, O_CREAT } = fs.constants;

// Memory storage so the server, not multer, controls how the target is opened.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024, files: 10 } });

function writeUpload(id, name, buffer) {
  if (!name || name === '.' || name === '..') throw Object.assign(new Error('invalid file name'), { status: 400 });
  const dir = store.safeWorkspacePath(id, 'uploads');
  try {
    fs.mkdirSync(dir); // parent is the trusted workspace root
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const rel = 'uploads/' + name;
  const dest = path.join(dir, name);
  // A symlink the agent planted at this name: remove the link itself. Only
  // "does not exist" is fine to ignore; any other failure aborts the upload.
  try {
    if (fs.lstatSync(dest).isSymbolicLink()) fs.unlinkSync(dest);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  // No O_TRUNC: if a race redirected the open, nothing outside is truncated
  // before the fd check below rejects it.
  const { fd } = store.openInWorkspace(id, rel, O_WRONLY | O_CREAT);
  try {
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, buffer);
  } finally {
    fs.closeSync(fd);
  }
  return rel;
}

app.post('/api/sessions/:id/files', (req, res) => {
  try {
    mustSession(req.params.id);
  } catch (e) {
    return fail(res, e);
  }
  upload.array('files')(req, res, (err) => {
    if (err) return fail(res, Object.assign(err, { status: 400 }));
    const names = [];
    try {
      for (const f of req.files || []) {
        // multer decodes names as latin1; restore UTF-8 so Chinese file names survive
        const name = path.basename(Buffer.from(f.originalname, 'latin1').toString('utf8'));
        names.push(writeUpload(req.params.id, name, f.buffer));
      }
    } catch (e) {
      return fail(res, Object.assign(e, { status: e.status || 400 }));
    }
    if (!names.length) return fail(res, Object.assign(new Error('no valid file in upload'), { status: 400 }));
    const ev = { kind: 'upload', files: names, ts: new Date().toISOString() };
    store.appendEvent(req.params.id, ev);
    runner.bus.emit('event:' + req.params.id, ev);
    res.status(201).json({ files: names });
  });
});

app.get('/api/sessions/:id/files', wrap((req, res) => {
  mustSession(req.params.id);
  res.json(store.listFiles(req.params.id));
}));

const INLINE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf' };

app.get('/api/sessions/:id/files/raw', wrap((req, res) => {
  mustSession(req.params.id);
  const rel = String(req.query.path || '');
  const { fd, stat } = store.openInWorkspace(req.params.id, rel, O_RDONLY);
  res.set('Content-Length', String(stat.size));
  if (req.query.download) {
    res.attachment(path.basename(rel));
  } else {
    // Inline preview as plain text for safety (never execute agent-written HTML in our origin)
    res.set('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self'");
    res.type(INLINE_TYPES[path.extname(rel).toLowerCase()] || 'text/plain; charset=utf-8');
  }
  const stream = fs.createReadStream(null, { fd, autoClose: true });
  res.on('close', () => stream.destroy());
  stream.on('error', (e) => fail(res, e));
  stream.pipe(res);
}));

app.get('/api/sessions/:id/archive', wrap(async (req, res) => {
  const s = mustSession(req.params.id);
  const files = store.listFiles(s.id); // regular files only; symlinks are never listed
  res.attachment(`workspace-${s.id.slice(0, 8)}.zip`);
  const zip = archiver('zip', { zlib: { level: 6 } });
  zip.on('error', (e) => fail(res, e));
  zip.pipe(res);
  for (const f of files) {
    let opened;
    try {
      opened = store.openInWorkspace(s.id, f.path, O_RDONLY);
    } catch {
      continue; // changed or swapped since listing: skip rather than follow it
    }
    // Read through the verified fd, one file at a time (bounded fds)
    let buf;
    try {
      buf = fs.readFileSync(opened.fd);
    } finally {
      fs.closeSync(opened.fd);
    }
    const done = new Promise((r) => zip.once('entry', r));
    zip.append(buf, { name: f.path });
    await done;
  }
  zip.finalize();
}));

runner.recoverInterrupted();
app.listen(PORT, () => console.log(`agent-workbench listening on :${PORT} (data: ${store.DATA_DIR})`));
