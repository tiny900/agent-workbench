#!/usr/bin/env node
// Export every session (turns, agent events, workspace file list) from a running
// instance into docs/evidence/<n>-<title>.md, as a readable run log.
// Usage: node scripts/export-evidence.js [base_url]
const fs = require('fs');
const path = require('path');

const B = process.argv[2] || 'http://localhost:8080';
const OUT = path.join(__dirname, '..', 'docs', 'evidence');
const get = async (u) => (await fetch(B + u)).json();
const fence = (s) => '```\n' + String(s ?? '').replace(/```/g, "'''") + '\n```';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const sessions = (await get('/api/sessions')).reverse(); // oldest first
  let n = 0;
  for (const meta of sessions) {
    const s = await get('/api/sessions/' + meta.id);
    const files = await get(`/api/sessions/${meta.id}/files`);
    const lines = [`# ${s.title}`, '', `- session: \`${s.id}\``, `- created: ${s.createdAt}`, `- agent thread: \`${s.agentThreadId || '-'}\``, ''];
    lines.push('## Turns', '', '| # | status | started | duration | tokens in/out |', '|---|---|---|---|---|');
    s.turns.forEach((t, i) => {
      const u = t.usage || {};
      lines.push(`| ${i + 1} | ${t.status} | ${t.startedAt} | ${t.durationMs ? (t.durationMs / 1000).toFixed(1) + 's' : '-'} | ${u.input_tokens ?? '-'} / ${u.output_tokens ?? '-'} |`);
    });
    lines.push('', '## Timeline', '');
    for (const ev of s.events) {
      if (ev.kind === 'user') lines.push(`### 👤 User (${ev.ts})`, '', ev.text, '');
      else if (ev.kind === 'text') lines.push('**Agent:**', '', ev.text, '');
      else if (ev.kind === 'tool_use') lines.push(`<details><summary>🔧 ${ev.name}</summary>`, '', fence(ev.input && (ev.input.command || ev.input.path || JSON.stringify(ev.input))), '');
      else if (ev.kind === 'tool_result') lines.push(`${ev.isError ? '✗ error' : '✓ output'}:`, '', fence(String(ev.output).slice(0, 1500)), '</details>', '');
      else if (ev.kind === 'result') lines.push(`> ${ev.isError ? '❌ turn failed: ' + ev.text : '✅ turn done'} · ${(ev.durationMs / 1000).toFixed(1)}s`, '');
      else if (['error', 'system', 'upload'].includes(ev.kind)) lines.push(`> _${ev.kind}: ${ev.text || (ev.files || []).join(', ')}_`, '');
    }
    lines.push('## Workspace files at export', '', ...files.map((f) => `- \`${f.path}\` (${f.size} B)`), '');
    n += 1;
    const name = `${n}-${s.title.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 30)}.md`;
    fs.writeFileSync(path.join(OUT, name), lines.join('\n'));
    console.log('wrote', name);
  }
})();
