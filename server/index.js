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
app.get('/api/sessions/:id/stream', wrap((req, res) => {
  mustSession(req.params.id);
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const send = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
  const key = 'event:' + req.params.id;
  runner.bus.on(key, send);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => {
    clearInterval(ping);
    runner.bus.off(key, send);
  });
}));

// ---- workspace files ----
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      try {
        const dir = store.safeWorkspacePath(req.params.id, 'uploads');
        fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
      } catch (e) {
        cb(e);
      }
    },
    // multer decodes names as latin1; restore UTF-8 so Chinese file names survive
    filename: (req, file, cb) => {
      const name = path.basename(Buffer.from(file.originalname, 'latin1').toString('utf8'));
      try {
        // If the agent left a symlink at this name, remove the link itself so the
        // upload cannot be written through it to a location outside the workspace.
        // basename() keeps it inside the uploads dir already validated in destination()
        const dest = path.join(store.safeWorkspacePath(req.params.id, 'uploads'), name);
        try {
          if (fs.lstatSync(dest).isSymbolicLink()) fs.unlinkSync(dest);
        } catch {}
        cb(null, name);
      } catch (e) {
        cb(e);
      }
    },
  }),
  limits: { fileSize: 50 * 1024 * 1024, files: 20 },
});

app.post('/api/sessions/:id/files', (req, res) => {
  try {
    mustSession(req.params.id);
  } catch (e) {
    return fail(res, e);
  }
  upload.array('files')(req, res, (err) => {
    if (err) return fail(res, Object.assign(err, { status: 400 }));
    const names = (req.files || []).map((f) => 'uploads/' + f.filename);
    store.appendEvent(req.params.id, { kind: 'upload', files: names, ts: new Date().toISOString() });
    runner.bus.emit('event:' + req.params.id, { kind: 'upload', files: names, ts: new Date().toISOString() });
    res.status(201).json({ files: names });
  });
});

app.get('/api/sessions/:id/files', wrap((req, res) => {
  mustSession(req.params.id);
  res.json(store.listFiles(req.params.id));
}));

app.get('/api/sessions/:id/files/raw', wrap((req, res) => {
  mustSession(req.params.id);
  const full = store.safeWorkspacePath(req.params.id, String(req.query.path || ''));
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw Object.assign(new Error('file not found'), { status: 404 });
  if (req.query.download) return res.download(full);
  // Inline preview as plain text for safety (never execute agent-written HTML in our origin)
  res.set('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self'");
  const ext = path.extname(full).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf'].includes(ext)) return res.sendFile(full);
  res.type('text/plain; charset=utf-8').sendFile(full);
}));

app.get('/api/sessions/:id/archive', wrap((req, res) => {
  const s = mustSession(req.params.id);
  res.attachment(`workspace-${s.id.slice(0, 8)}.zip`);
  const zip = archiver('zip', { zlib: { level: 6 } });
  zip.on('error', (e) => fail(res, e));
  zip.pipe(res);
  // Same list the UI shows: regular files only, symlinks are never followed.
  const root = store.workspaceDir(s.id);
  for (const f of store.listFiles(s.id)) zip.file(path.join(root, f.path), { name: f.path });
  zip.finalize();
}));

runner.recoverInterrupted();
app.listen(PORT, () => console.log(`agent-workbench listening on :${PORT} (data: ${store.DATA_DIR})`));
