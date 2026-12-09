#!/usr/bin/env node
// Upload regression test: streaming (constant server memory), size limits,
// integrity, and fail-closed fd verification. Needs the compose stack running.
// Usage: node scripts/upload-test.js [base_url]
const { execFileSync } = require('child_process');
const crypto = require('crypto');

const B = process.argv[2] || 'http://localhost:8080';
const MB = 1024 * 1024;
let pass = 0;
let fail = 0;
const check = (name, got, want, cmp = (a, b) => a === b) => {
  const ok = cmp(got, want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` (expected ${want}, got ${got})`}`);
  ok ? pass++ : fail++;
};
const dx = (cmd) => execFileSync('docker', ['compose', 'exec', '-T', 'workbench', 'sh', '-c', cmd], { encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } }).trim();
// Peak resident memory (VmHWM) of the main server process, in MB
const serverPid = () => dx("for p in $(pgrep -f 'node /app/server/index.js'); do tr '\\0' '\\n' </proc/$p/environ | grep -q '^PORT=8090$' || { echo $p; break; }; done");
const peakMB = (pid) => Number(dx(`grep VmHWM /proc/${pid}/status`).match(/(\d+)/)[1]) / 1024;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function post(sid, files) {
  const f = new FormData();
  for (const [name, buf] of files) f.append('files', new Blob([buf]), name);
  const r = await fetch(`${B}/api/sessions/${sid}/files`, { method: 'POST', body: f });
  return { status: r.status, body: await r.text() };
}

(async () => {
  const sid = (await (await fetch(`${B}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).id;
  const pid = serverPid();

  // 1) 4 x 45 MB in one request: server memory must not grow with upload size
  const before = peakMB(pid);
  const parts = [0, 1, 2, 3].map((i) => [`big${i}.bin`, crypto.randomBytes(45 * MB)]);
  const r1 = await post(sid, parts);
  const grew = peakMB(pid) - before;
  check('4 x 45 MB upload accepted', r1.status, 201);
  console.log(`      server peak RSS grew by ${grew.toFixed(1)} MB for 180 MB uploaded`);
  check('server peak memory grew < 60 MB (streamed, not buffered)', grew, 60, (a, b) => a < b);

  // 2) integrity through the verified-fd write and read paths
  const dl = Buffer.from(await (await fetch(`${B}/api/sessions/${sid}/files/raw?path=uploads/big2.bin&download=1`)).arrayBuffer());
  check('downloaded file matches uploaded bytes', sha(dl), sha(parts[2][1]));

  // 3) limits
  const r2 = await post(sid, [['too-big.bin', Buffer.alloc(51 * MB)]]);
  check('file over 50 MB rejected with 413', r2.status, 413);
  const listed = await (await fetch(`${B}/api/sessions/${sid}/files`)).json();
  check('rejected partial file not left behind', listed.some((f) => f.path === 'uploads/too-big.bin'), false);
  const r3 = await post(sid, Array.from({ length: 11 }, (_, i) => [`f${i}.txt`, Buffer.from('x')]));
  check('more than 10 files rejected', r3.status, 400);

  // 4) fail closed: if /proc/self/fd cannot be read, access is refused (unless explicitly allowed)
  const probe = (env) =>
    dx(`cd /app && ${env} DATA_DIR=/tmp/fc-data node -e "
      const fs=require('fs'); const store=require('./server/store');
      const s=store.createSession('fc'); fs.writeFileSync(store.workspaceDir(s.id)+'/a.txt','hi');
      const real=fs.readlinkSync; fs.readlinkSync=(p,...a)=>{ if(String(p).startsWith('/proc/self/fd/')) throw new Error('EACCES'); return real(p,...a); };
      try { const {fd}=store.openInWorkspace(s.id,'a.txt',fs.constants.O_RDONLY); fs.closeSync(fd); console.log('allowed'); }
      catch(e){ console.log('refused:'+e.status); }
      fs.rmSync('/tmp/fc-data',{recursive:true,force:true});"`);
  check('unverifiable fd location is refused', probe(''), 'refused:500');
  check('explicit dev opt-in allows it', probe('WORKBENCH_ALLOW_UNVERIFIED_FS=1'), 'allowed');

  await fetch(`${B}/api/sessions/${sid}`, { method: 'DELETE' });
  console.log(`---- ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
