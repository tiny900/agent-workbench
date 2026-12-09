#!/bin/sh
# Stand-in for `codex exec --json` used by scripts/cancel-test.sh: prints Codex-style
# JSONL, then starts writers that escape in different ways, like real agent commands can.
[ "${1:-}" = "--version" ] && { echo 'fake-agent 0.0'; exit 0; }  # health check probe
W='while :; do date >> "$1"; sleep 0.2; done'
echo '{"type":"thread.started","thread_id":"fake-thread"}'
echo '{"type":"turn.started"}'
echo '{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"long running writers"}}'
sh -c "$W" writer-child tick_child.log &                 # plain background child
setsid sh -c "$W" writer-setsid tick_setsid.log &         # new session/process group
( sh -c "$W" writer-orphan tick_orphan.log & ) &          # double fork: reparented away
trap 'exit 0' TERM                                         # like codex: exit on TERM, children left behind
sleep 1000 & wait
