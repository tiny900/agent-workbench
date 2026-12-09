// Runs one "turn" of a session by spawning the Codex CLI in headless mode
// (`codex exec --json`, or `codex exec resume <thread>` for follow-ups) and
// translating its JSONL output into normalized UI events.
const { spawn } = require('child_process');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const store = require('./store');

const AGENT_BIN = process.env.AGENT_BIN || 'codex';
const TURN_TIMEOUT_MS = Number(process.env.TURN_TIMEOUT_MS || 20 * 60 * 1000);
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 3);

const bus = new EventEmitter(); // emits `event:<sessionId>` for SSE subscribers
bus.setMaxListeners(0);
const running = new Map(); // sessionId -> { child, turnId, cancelled, timer }

function emit(sessionId, ev) {
  ev.ts = ev.ts || new Date().toISOString();
  store.appendEvent(sessionId, ev);
  bus.emit('event:' + sessionId, ev);
}

function isRunning(sessionId) {
  return running.has(sessionId);
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
  }
  return JSON.stringify(content);
}

function truncate(s, n = 4000) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more chars)` : s;
}

// Translate one Codex JSONL message into zero or more UI events.
const NOISE = /Model metadata for .* not found|is deprecated/;
function translate(msg, turnId) {
  const out = [];
  const it = msg.item || {};
  if (msg.type === 'thread.started') {
    out.push({ turnId, kind: 'system', text: 'Agent started (Codex, thread ' + String(msg.thread_id).slice(0, 8) + ')' });
  } else if (msg.type === 'item.started' && it.type === 'command_execution') {
    out.push({ turnId, kind: 'tool_use', toolId: it.id, name: 'shell', input: { command: it.command } });
  } else if (msg.type === 'item.completed') {
    if (it.type === 'agent_message' && it.text && it.text.trim()) out.push({ turnId, kind: 'text', text: it.text });
    else if (it.type === 'command_execution') {
      const code = it.exit_code;
      out.push({ turnId, kind: 'tool_result', toolId: it.id, isError: code != null && code !== 0, output: truncate(it.aggregated_output) + (code ? `\n[exit ${code}]` : '') });
    } else if (it.type === 'file_change') {
      const desc = (it.changes || []).map((c) => `${c.kind} ${c.path}`).join('\n');
      out.push({ turnId, kind: 'tool_use', toolId: it.id, name: 'edit files', input: { path: desc } });
      out.push({ turnId, kind: 'tool_result', toolId: it.id, isError: it.status === 'failed', output: desc });
    } else if (it.type === 'reasoning' && it.text) out.push({ turnId, kind: 'reasoning', text: truncate(it.text, 2000) });
    else if (it.type === 'todo_list') out.push({ turnId, kind: 'plan', items: it.items || [] });
    else if (it.type === 'error' && it.message && !NOISE.test(it.message)) out.push({ turnId, kind: 'system', text: it.message });
    else if (['mcp_tool_call', 'web_search'].includes(it.type)) {
      out.push({ turnId, kind: 'tool_use', toolId: it.id, name: it.type, input: it });
      out.push({ turnId, kind: 'tool_result', toolId: it.id, isError: it.status === 'failed', output: truncate(JSON.stringify(it.result || it.status || '')) });
    }
  } else if (msg.type === 'item.updated' && it.type === 'todo_list') {
    out.push({ turnId, kind: 'plan', items: it.items || [] });
  } else if (msg.type === 'error' && msg.message) {
    out.push({ turnId, kind: 'error', text: 'Model/API error: ' + truncate(msg.message, 1000) });
  }
  return out;
}

function updateTurn(sessionId, turnId, patch) {
  const s = store.loadSession(sessionId);
  if (!s) return null;
  const t = s.turns.find((x) => x.id === turnId);
  if (t) Object.assign(t, patch);
  if (patch.agentThreadId) s.agentThreadId = patch.agentThreadId;
  store.saveSession(s);
  bus.emit('event:' + sessionId, { turnId, kind: 'turn', turn: t, ts: new Date().toISOString() });
  return t;
}

function startTurn(sessionId, prompt) {
  if (running.has(sessionId)) throw Object.assign(new Error('a task is already running in this session'), { status: 409 });
  if (running.size >= MAX_CONCURRENT) {
    throw Object.assign(new Error(`too many tasks running (limit ${MAX_CONCURRENT}); wait or cancel one`), { status: 429 });
  }
  const s = store.loadSession(sessionId);
  if (!s) throw Object.assign(new Error('session not found'), { status: 404 });

  const turn = { id: crypto.randomUUID(), prompt, status: 'running', startedAt: new Date().toISOString() };
  s.turns.push(turn);
  if (s.turns.length === 1 && (s.title === 'New session' || !s.title)) s.title = prompt.slice(0, 40);
  store.saveSession(s);
  emit(sessionId, { turnId: turn.id, kind: 'user', text: prompt });
  bus.emit('event:' + sessionId, { turnId: turn.id, kind: 'turn', turn });

  run(sessionId, turn.id, prompt, s.agentThreadId, false);
  return turn;
}

// ---- process tree control ----
// Agent commands can outlive the CLI (background jobs, setsid, double fork), so
// "stopped" must mean every process of the turn is gone, not just the CLI.
// Each turn's processes carry WORKBENCH_TURN=<turnId> in their environment
// (inherited by all descendants, also after setsid/reparenting), and we also
// walk the parent/child tree from the CLI's pid. Linux /proc only.
const fs = require('fs');

function procList() {
  const out = [];
  let ents = [];
  try {
    ents = fs.readdirSync('/proc');
  } catch {
    return out; // not Linux (local dev): fall back to killing the CLI only
  }
  for (const d of ents) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      let env = '';
      try {
        env = fs.readFileSync(`/proc/${d}/environ`, 'latin1');
      } catch {}
      out.push({ pid: Number(d), ppid, env });
    } catch {} // process exited while scanning
  }
  return out;
}

function turnPids(rootPid, turnId) {
  const procs = procList();
  const marker = `WORKBENCH_TURN=${turnId}\0`;
  const found = new Set(procs.filter((p) => p.env.includes(marker)).map((p) => p.pid));
  if (rootPid) found.add(rootPid);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of procs) {
      if (!found.has(p.pid) && found.has(p.ppid)) {
        found.add(p.pid);
        grew = true;
      }
    }
  }
  found.delete(process.pid);
  // only pids that still exist
  return [...found].filter((pid) => procs.some((p) => p.pid === pid) || pid === rootPid);
}

function signalAll(pids, sig) {
  for (const pid of pids) {
    try {
      process.kill(pid, sig);
    } catch {} // already gone
  }
}

// TERM everything, then KILL survivors; resolves once no process of the turn is left.
async function killTurnTree(rootPid, turnId, graceMs = 3000) {
  const alive = () => turnPids(null, turnId).concat(rootPid && isAlive(rootPid) ? [rootPid] : []);
  signalAll(turnPids(rootPid, turnId), 'SIGTERM');
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && alive().length) await sleep(100);
  for (let i = 0; i < 20 && alive().length; i++) {
    signalAll(turnPids(rootPid, turnId), 'SIGKILL');
    await sleep(100);
  }
  return alive().length === 0;
}

function isAlive(pid) {
  try {
    const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return !/\) [ZX] /.test(st); // zombie/dead counts as gone
  } catch {
    return false;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(sessionId, turnId, prompt, resumeId, isRetry) {
  const common = ['--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox'];
  if (process.env.MODEL_NAME) common.push('-m', process.env.MODEL_NAME);
  // The container is the sandbox; Codex's own sandbox (landlock/seccomp) is unavailable in most Docker setups.
  const args = resumeId ? ['exec', 'resume', ...common, resumeId, prompt] : ['exec', ...common, prompt];

  let child;
  try {
    child = spawn(AGENT_BIN, args, { cwd: store.workspaceDir(sessionId), env: { ...process.env, WORKBENCH_TURN: turnId }, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    emit(sessionId, { turnId, kind: 'error', text: 'Failed to start agent CLI: ' + e.message });
    updateTurn(sessionId, turnId, { status: 'error', endedAt: new Date().toISOString(), error: e.message });
    return;
  }

  const state = { child, turnId, cancelled: false, timedOut: false, gotResult: false, stderr: '', lastText: '', failMsg: '' };
  state.timer = setTimeout(() => {
    state.timedOut = true;
    killTurnTree(child.pid, turnId);
  }, TURN_TIMEOUT_MS);
  running.set(sessionId, state);
  const startedMs = Date.now();

  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        emit(sessionId, { turnId, kind: 'stderr', text: truncate(line, 2000) });
        continue;
      }
      if (msg.type === 'thread.started' && msg.thread_id) updateTurn(sessionId, turnId, { agentThreadId: msg.thread_id });
      if (msg.type === 'item.completed' && msg.item && msg.item.type === 'agent_message') state.lastText = msg.item.text || '';
      for (const ev of translate(msg, turnId)) emit(sessionId, ev);
      if (msg.type === 'turn.completed' || msg.type === 'turn.failed') {
        state.gotResult = true;
        const ok = msg.type === 'turn.completed';
        const u = msg.usage || {};
        const errMsg = ok ? undefined : (msg.error && msg.error.message) || 'turn failed';
        emit(sessionId, {
          turnId,
          kind: 'result',
          isError: !ok,
          subtype: ok ? 'success' : 'turn_failed',
          text: ok ? '' : errMsg,
          durationMs: Date.now() - startedMs,
          tokens: { input: u.input_tokens, cached: u.cached_input_tokens, output: u.output_tokens },
        });
        // Applied in 'close' so the UI only unlocks once the process is really gone
        state.finalPatch = {
          status: ok ? 'done' : 'error',
          endedAt: new Date().toISOString(),
          result: truncate(state.lastText, 20000),
          durationMs: Date.now() - startedMs,
          usage: u,
          error: errMsg,
        };
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    state.stderr += chunk.toString('utf8');
    if (state.stderr.length > 20000) state.stderr = state.stderr.slice(-20000);
  });

  child.on('error', (e) => {
    state.stderr += '\n' + e.message;
  });

  // 'close' waits for stdout to close, which a leftover background command that
  // inherited the pipe can hold open forever. Use 'exit', then make sure the
  // whole process tree of the turn is gone before reporting any final state.
  let finished = false;
  child.on('exit', (code) => {
    if (finished) return;
    finished = true;
    clearTimeout(state.timer);
    setTimeout(() => finish(code), 200); // let buffered stdout lines arrive
  });
  const finish = async (code) => {
    const clean = await killTurnTree(child.pid, turnId, state.cancelled || state.timedOut ? 1000 : 3000);
    if (!clean) emit(sessionId, { turnId, kind: 'error', text: 'Some processes started by this task could not be stopped.' });
    child.stdout.destroy();
    child.stderr.destroy();
    running.delete(sessionId);
    if (state.gotResult) {
      updateTurn(sessionId, turnId, state.finalPatch);
      return;
    }
    const now = new Date().toISOString();
    if (state.cancelled) {
      emit(sessionId, { turnId, kind: 'error', text: 'Task cancelled by user. Files written so far are kept.' });
      updateTurn(sessionId, turnId, { status: 'cancelled', endedAt: now });
      return;
    }
    if (state.timedOut) {
      emit(sessionId, { turnId, kind: 'error', text: `Task stopped after the ${Math.round(TURN_TIMEOUT_MS / 60000)} min time limit.` });
      updateTurn(sessionId, turnId, { status: 'error', endedAt: now, error: 'timeout' });
      return;
    }
    // The CLI's local transcript can be missing (e.g. data volume reset): retry once without --resume.
    if (resumeId && !isRetry && /no (conversation|session|thread|rollout).*found|not found.*(session|thread)/i.test(state.stderr)) {
      emit(sessionId, { turnId, kind: 'system', text: 'Previous agent context not found; continuing in a fresh agent context (workspace files are kept).' });
      return run(sessionId, turnId, prompt, null, true);
    }
    const detail = state.stderr.trim().split('\n').slice(-8).join('\n') || `exit code ${code}`;
    emit(sessionId, { turnId, kind: 'error', text: 'Agent exited unexpectedly: ' + truncate(detail, 3000) });
    updateTurn(sessionId, turnId, { status: 'error', endedAt: now, error: `exit ${code}` });
  };
}

function cancel(sessionId) {
  const st = running.get(sessionId);
  if (!st) return false;
  if (st.cancelled) return true;
  st.cancelled = true;
  // finish() (on the CLI's exit) reports "cancelled" only after the whole tree is gone
  killTurnTree(st.child.pid, st.turnId);
  return true;
}

// On boot, any turn still marked running belongs to a process that died with the server.
function recoverInterrupted() {
  for (const meta of store.listSessions()) {
    const s = store.loadSession(meta.id);
    let changed = false;
    for (const t of s.turns) {
      if (t.status === 'running') {
        t.status = 'interrupted';
        t.endedAt = new Date().toISOString();
        store.appendEvent(s.id, { turnId: t.id, kind: 'error', ts: t.endedAt, text: 'Server restarted while this task was running. Send a message to continue.' });
        changed = true;
      }
    }
    if (changed) store.saveSession(s);
  }
}

module.exports = { bus, startTurn, cancel, isRunning, recoverInterrupted, runningCount: () => running.size };
