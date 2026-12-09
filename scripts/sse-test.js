#!/usr/bin/env node
// Regression test for SSE replay: events logged while no stream is connected
// (between the history fetch and subscribing, or during a dropped connection)
// must be delivered on (re)connect exactly once and in order. Uses upload events,
// so it costs no model tokens. Usage: node scripts/sse-test.js [base_url]
const B = process.argv[2] || 'http://localhost:8080';
let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` (expected ${JSON.stringify(want)}, got ${JSON.stringify(got)})`}`);
  ok ? pass++ : fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function upload(sid, name) {
  const f = new FormData();
  f.append('files', new Blob([name]), name);
  await fetch(`${B}/api/sessions/${sid}/files`, { method: 'POST', body: f });
}

// Collect SSE events for `ms` milliseconds; returns uploaded file names in arrival order.
async function collect(sid, { after, lastEventId, during, ms = 1200 } = {}) {
  const ctrl = new AbortController();
  const headers = lastEventId ? { 'Last-Event-ID': String(lastEventId) } : {};
  const url = `${B}/api/sessions/${sid}/stream` + (after != null ? `?after=${after}` : '');
  const res = await fetch(url, { headers, signal: ctrl.signal });
  const names = [];
  const ids = [];
  const reader = res.body.getReader();
  let buf = '';
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += Buffer.from(value).toString('utf8');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const id = block.match(/^id: (\d+)$/m);
          const data = block.match(/^data: (.*)$/m);
          if (id) ids.push(Number(id[1]));
          if (data) {
            const ev = JSON.parse(data[1]);
            if (ev.kind === 'upload') names.push(ev.files[0].replace('uploads/', ''));
          }
        }
      }
    } catch {} // aborted
  })();
  await sleep(300);
  if (during) await during();
  await sleep(ms);
  ctrl.abort();
  await pump;
  return { names, ids };
}

(async () => {
  const sid = (await (await fetch(`${B}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).id;
  await upload(sid, 'a.txt');
  const hist = await (await fetch(`${B}/api/sessions/${sid}`)).json();
  const lastSeq = Math.max(0, ...hist.events.map((e) => e.seq || 0));
  check('history events carry seq', lastSeq, 1);

  // Events produced after the history fetch but before the stream connects
  await upload(sid, 'b.txt');
  await upload(sid, 'c.txt');
  let r = await collect(sid, { after: lastSeq });
  check('gap after history fetch is replayed in order', r.names, ['b.txt', 'c.txt']);
  check('replayed events carry SSE ids', r.ids, [2, 3]);

  // Browser reconnect: EventSource sends Last-Event-ID of the last event it saw
  await upload(sid, 'd.txt'); // produced while "disconnected"
  r = await collect(sid, { after: lastSeq, lastEventId: 3 });
  check('reconnect with Last-Event-ID gets only the missed event', r.names, ['d.txt']);

  // Live delivery still works, and replay + live overlap yields no duplicates
  r = await collect(sid, { after: 4, during: () => upload(sid, 'e.txt') });
  check('live event delivered once', r.names, ['e.txt']);
  r = await collect(sid, { after: 0 });
  check('full replay has no gaps or duplicates', r.names, ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']);

  await fetch(`${B}/api/sessions/${sid}`, { method: 'DELETE' });
  console.log(`---- ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
