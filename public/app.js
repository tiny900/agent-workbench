// Vanilla JS client: session list, live timeline over SSE, workspace file panel.
const $ = (id) => document.getElementById(id);
const api = async (url, opts = {}) => {
  const r = await fetch(url, { headers: opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}, ...opts });
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = (await r.json()).error || msg; } catch {}
    throw new Error(msg);
  }
  return r.status === 204 ? null : r.json();
};

const STATUS_TEXT = { idle: '空闲', running: '执行中', done: '已完成', error: '出错', cancelled: '已停止', interrupted: '已中断' };
let current = null; // current session id
let es = null; // EventSource
let toolNodes = {}; // toolId -> details element
let knownFiles = new Set();
let runningNode = null;
let lastSeq = 0; // highest event seq rendered for the current session

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// Tiny, safe markdown: fenced code, inline code, bold. Everything else stays escaped text.
function md(s) {
  const parts = String(s ?? '').split(/```[\w-]*\n?/);
  return parts
    .map((p, i) => (i % 2 ? `<pre>${esc(p)}</pre>` : esc(p).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')))
    .join('');
}
function fmtSize(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
function toolSummary(name, input = {}) {
  const v = input.file_path || input.path || input.command || input.pattern || input.url || input.description || '';
  return `<b>${esc(name)}</b> ${esc(String(v).slice(0, 120))}`;
}

// ---------- sessions ----------
async function loadSessions() {
  const list = await api('/api/sessions');
  $('sessionList').innerHTML = list
    .map((s) => `<li data-id="${s.id}" class="${s.id === current ? 'active' : ''}"><span class="dot ${s.status}"></span><span class="name" title="${esc(s.title)}">${esc(s.title)}</span><span class="small muted">${s.turnCount}</span></li>`)
    .join('') || '<li class="muted small">还没有会话</li>';
}
$('sessionList').onclick = (e) => {
  const li = e.target.closest('li[data-id]');
  if (li) location.hash = li.dataset.id;
};
$('newSession').onclick = async () => {
  const s = await api('/api/sessions', { method: 'POST', body: JSON.stringify({}) });
  location.hash = s.id;
  setTimeout(() => $('input').focus(), 50);
};
$('deleteSession').onclick = async () => {
  if (!current || !confirm('删除这个会话及其工作区文件？此操作不可恢复。')) return;
  await api('/api/sessions/' + current, { method: 'DELETE' });
  location.hash = '';
};
$('title').onchange = async () => {
  await api('/api/sessions/' + current, { method: 'PATCH', body: JSON.stringify({ title: $('title').value }) });
  loadSessions();
};

async function openSession(id) {
  if (es) { es.close(); es = null; }
  current = id;
  toolNodes = {};
  runningNode = null;
  if (!id) {
    $('chat').hidden = true; $('files').hidden = true; $('empty').hidden = false;
    return loadSessions();
  }
  let s;
  try {
    s = await api('/api/sessions/' + id);
  } catch (e) {
    alert('打开会话失败：' + e.message);
    location.hash = '';
    return;
  }
  $('empty').hidden = true; $('chat').hidden = false; $('files').hidden = false;
  $('title').value = s.title;
  $('timeline').innerHTML = '';
  $('pendingUploads').textContent = '';
  lastSeq = 0;
  for (const ev of s.events) {
    renderEvent(ev);
    lastSeq = Math.max(lastSeq, ev.seq || 0);
  }
  setStatus(s.running ? 'running' : (s.turns.at(-1) || {}).status || 'idle');
  $('zipLink').href = `/api/sessions/${id}/archive`;
  knownFiles = null;
  await loadFiles();
  loadSessions();
  scrollDown(true);

  // ?after= replays anything logged since the history fetch; on reconnects the
  // browser also sends Last-Event-ID, so gaps during a dropped connection are refilled.
  es = new EventSource(`/api/sessions/${id}/stream?after=${lastSeq}`);
  let dropped = false;
  es.onopen = async () => {
    if (!dropped || current !== id) return;
    dropped = false;
    // Status ('turn') messages are not replayed; re-read the current state after a gap.
    try {
      const fresh = await api('/api/sessions/' + id);
      if (current === id) setStatus(fresh.running ? 'running' : (fresh.turns.at(-1) || {}).status || 'idle');
      loadSessions();
      loadFiles();
    } catch {}
  };
  es.onmessage = (m) => {
    const ev = JSON.parse(m.data);
    if (ev.seq) {
      if (ev.seq <= lastSeq) return; // already rendered
      lastSeq = ev.seq;
    }
    if (ev.kind === 'turn') {
      setStatus(ev.turn && ev.turn.status);
      loadSessions().then(() => {
        const li = document.querySelector(`#sessionList li[data-id="${current}"] .name`);
        if (li && document.activeElement !== $('title')) $('title').value = li.textContent;
      });
      if (ev.turn && ev.turn.status !== 'running') loadFiles();
      return;
    }
    renderEvent(ev);
    scrollDown();
    if (ev.kind === 'tool_result' || ev.kind === 'upload' || ev.kind === 'result') scheduleFiles();
  };
  es.onerror = () => { dropped = true; /* EventSource reconnects automatically */ };
}

function setStatus(st) {
  st = st || 'idle';
  const b = $('statusBadge');
  b.className = 'badge ' + st;
  b.textContent = STATUS_TEXT[st] || st;
  const run = st === 'running';
  $('sendBtn').disabled = run;
  $('cancelBtn').hidden = !run;
  if (run && !runningNode) {
    runningNode = document.createElement('div');
    runningNode.className = 'msg thinking';
    runningNode.textContent = '● 助手正在工作… 你可以离开页面，稍后回来查看。';
    $('timeline').appendChild(runningNode);
  } else if (!run && runningNode) {
    runningNode.remove();
    runningNode = null;
  }
}

function add(html, cls = 'msg') {
  const d = document.createElement('div');
  d.className = cls;
  d.innerHTML = html;
  if (runningNode) $('timeline').insertBefore(d, runningNode); else $('timeline').appendChild(d);
  return d;
}

function renderEvent(ev) {
  switch (ev.kind) {
    case 'user':
      add(`<div class="who">你 · ${new Date(ev.ts).toLocaleString()}</div><div class="bubble">${esc(ev.text)}</div>`, 'msg user');
      break;
    case 'text':
      add(`<div class="who">助手</div><div class="agent-text">${md(ev.text)}</div>`);
      break;
    case 'tool_use': {
      const d = add(`<details class="tool"><summary>🔧 ${toolSummary(ev.name, ev.input)}</summary><div class="small muted">输入</div><pre>${esc(JSON.stringify(ev.input, null, 2))}</pre><div class="out small muted">等待结果…</div></details>`);
      toolNodes[ev.toolId] = d.querySelector('details');
      break;
    }
    case 'tool_result': {
      const det = toolNodes[ev.toolId];
      if (det) {
        if (ev.isError) det.classList.add('err');
        det.querySelector('.out').outerHTML = `<div class="small muted">输出${ev.isError ? '（错误）' : ''}</div><pre>${esc(ev.output)}</pre>`;
        det.querySelector('summary').insertAdjacentHTML('beforeend', ev.isError ? ' ✗' : ' ✓');
      }
      break;
    }
    case 'result': {
      const tk = ev.tokens || {};
      const meta = [ev.durationMs ? (ev.durationMs / 1000).toFixed(1) + 's' : '', tk.input != null ? `tokens in ${tk.input} (cached ${tk.cached || 0}) / out ${tk.output}` : ''].filter(Boolean).join(' · ');
      if (ev.isError) add(`<div class="err-box">任务未正常完成（${esc(ev.subtype)}）${ev.text ? '\n' + esc(ev.text) : ''}</div><div class="result-meta">${meta}</div>`);
      else add(`<div class="result-meta">✅ 本轮完成 · ${meta}</div>`);
      break;
    }
    case 'error':
      add(`<div class="err-box">⚠ ${esc(ev.text)}</div>`);
      break;
    case 'upload':
      add(`📎 已上传：${ev.files.map(esc).join('，')}`, 'msg sys');
      break;
    case 'reasoning':
      add(`<details class="tool"><summary>💭 思考</summary><pre>${esc(ev.text)}</pre></details>`);
      break;
    case 'plan':
      add(`<div class="agent-text small">📋 计划\n${ev.items.map((i) => (i.completed ? '☑ ' : '☐ ') + esc(i.text)).join('\n')}</div>`);
      break;
    case 'system':
      add(esc(ev.text), 'msg sys');
      break;
    case 'stderr':
      add(`<details class="tool"><summary>CLI 输出</summary><pre>${esc(ev.text)}</pre></details>`);
      break;
  }
}

function scrollDown(force) {
  const t = $('timeline');
  if (force || t.scrollHeight - t.scrollTop - t.clientHeight < 200) t.scrollTop = t.scrollHeight;
}

// ---------- composer ----------
$('composer').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('input').value.trim();
  if (!text || !current) return;
  $('sendBtn').disabled = true;
  try {
    await api(`/api/sessions/${current}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
    $('input').value = '';
    $('pendingUploads').textContent = '';
  } catch (err) {
    alert('发送失败：' + err.message);
    $('sendBtn').disabled = false;
  }
};
$('input').onkeydown = (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('composer').requestSubmit();
};
$('cancelBtn').onclick = () => api(`/api/sessions/${current}/cancel`, { method: 'POST' });
$('fileInput').onchange = async () => {
  const files = $('fileInput').files;
  if (!files.length) return;
  const fd = new FormData();
  for (const f of files) fd.append('files', f);
  $('pendingUploads').textContent = '上传中…';
  try {
    const r = await api(`/api/sessions/${current}/files`, { method: 'POST', body: fd });
    $('pendingUploads').textContent = '已上传到工作区：' + r.files.join('，') + '（在消息里告诉助手要怎么处理）';
  } catch (err) {
    $('pendingUploads').textContent = '上传失败：' + err.message;
  }
  $('fileInput').value = '';
};

// ---------- files ----------
let filesTimer = null;
function scheduleFiles() { clearTimeout(filesTimer); filesTimer = setTimeout(loadFiles, 800); }
async function loadFiles() {
  if (!current) return;
  const id = current;
  const files = await api(`/api/sessions/${id}/files`);
  if (id !== current) return;
  const prev = knownFiles;
  knownFiles = new Set(files.map((f) => f.path + f.mtime));
  $('fileList').innerHTML = files.length
    ? files.map((f) => `<li data-path="${esc(f.path)}" class="${prev && !prev.has(f.path + f.mtime) ? 'fresh' : ''}" title="${esc(f.path)}"><span class="fname">${esc(f.path)}</span><span class="small muted">${fmtSize(f.size)}</span></li>`).join('')
    : '<li class="muted small">工作区还是空的</li>';
}
$('refreshFiles').onclick = loadFiles;
$('fileList').onclick = async (e) => {
  const li = e.target.closest('li[data-path]');
  if (!li) return;
  const p = li.dataset.path;
  const url = `/api/sessions/${current}/files/raw?path=${encodeURIComponent(p)}`;
  $('preview').hidden = false;
  $('previewName').textContent = p;
  $('previewDownload').href = url + '&download=1';
  if (/\.(png|jpe?g|gif|webp|pdf)$/i.test(p)) {
    $('previewBody').innerHTML = `<a href="${url}" target="_blank">在新标签页打开</a>`;
    return;
  }
  const r = await fetch(url);
  const t = await r.text();
  $('previewBody').textContent = t.length > 200000 ? t.slice(0, 200000) + '\n…（已截断，请下载查看）' : t;
};
$('closePreview').onclick = () => { $('preview').hidden = true; };

// ---------- boot ----------
async function health() {
  try {
    const h = await api('/api/health');
    $('health').textContent = h.ok ? `${h.cli} · ${h.model || '默认模型'}${h.apiConfigured ? '' : ' · ⚠ 未配置 API'}` : '⚠ Agent CLI 不可用';
  } catch { $('health').textContent = '⚠ 服务不可达'; }
}
window.onhashchange = () => openSession(location.hash.slice(1) || null);
health();
openSession(location.hash.slice(1) || null);
setInterval(loadSessions, 5000); // keep other sessions' status fresh
