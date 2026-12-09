#!/usr/bin/env bash
# Plants symlinks inside a session workspace (as the agent could) and checks that
# no file endpoint follows them out of the workspace. Needs the compose stack running.
# Usage: scripts/symlink-test.sh [base_url]
set -u
B="${1:-http://localhost:8080}"
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1 (expected $3, got $2)"; fail=$((fail+1)); fi; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
dx() { docker compose exec -T workbench sh -c "$1"; }

SID=$(curl -s -X POST "$B/api/sessions" -H 'content-type: application/json' -d '{"title":"symlink-test"}' | sed -E 's/.*"id":"([^"]+)".*/\1/')
W=/data/sessions/$SID/workspace
dx "echo inside > $W/ok.txt; echo SECRET > /data/outside.txt; \
    ln -s /data/outside.txt $W/leak.txt; ln -s /data $W/datadir; ln -s /nonexistent $W/dangling; \
    mkdir -p /tmp/elsewhere && ln -s /tmp/elsewhere $W/uploads"

check "regular file still readable" "$(curl -s "$B/api/sessions/$SID/files/raw?path=ok.txt")" "inside"
check "file symlink to outside blocked" "$(code "$B/api/sessions/$SID/files/raw?path=leak.txt")" "400"
check "file symlink download blocked" "$(code "$B/api/sessions/$SID/files/raw?path=leak.txt&download=1")" "400"
check "dir symlink traversal blocked" "$(code "$B/api/sessions/$SID/files/raw?path=datadir/outside.txt")" "400"
check "dangling symlink blocked" "$(code "$B/api/sessions/$SID/files/raw?path=dangling")" "400"
check "symlinks not listed" "$(curl -s "$B/api/sessions/$SID/files" | grep -c 'leak\|datadir\|dangling')" "0"
check "zip has no outside content" "$(curl -s "$B/api/sessions/$SID/archive" | grep -c SECRET)" "0"
printf 'x\n' > /tmp/symlink_upload.txt
check "upload into symlinked uploads/ blocked" "$(code -F "files=@/tmp/symlink_upload.txt" "$B/api/sessions/$SID/files")" "400"
check "nothing written outside" "$(dx 'ls /tmp/elsewhere | wc -l' | tr -d ' \r')" "0"

# A symlink at the exact upload file name must be replaced, not written through.
dx "rm $W/uploads; mkdir $W/uploads; ln -s /data/outside.txt $W/uploads/symlink_upload.txt"
check "upload over planted file symlink ok" "$(code -F "files=@/tmp/symlink_upload.txt" "$B/api/sessions/$SID/files")" "201"
check "outside file untouched" "$(dx 'cat /data/outside.txt' | tr -d '\r')" "SECRET"
check "upload stored as regular file" "$(curl -s "$B/api/sessions/$SID/files/raw?path=uploads/symlink_upload.txt")" "x"

# Filename ".." would resolve to the workspace root itself.
check "upload named .. rejected" "$(node -e "const f=new FormData();f.append('files',new Blob(['x']),'..');fetch('$B/api/sessions/$SID/files',{method:'POST',body:f}).then(r=>console.log(r.status))")" "400"

# Race: swap a directory between a real dir and a symlink to outside while
# downloading through it. The fd check must never return outside content.
dx "mkdir -p /data/outside_dir && echo SECRET > /data/outside_dir/f.txt; mkdir -p $W/real && echo inside > $W/real/f.txt; \
    ln -sfn real $W/sub; nohup sh -c 'i=0; while [ \$i -lt 4000 ]; do ln -sfn /data/outside_dir $W/sub; ln -sfn real $W/sub; i=\$((i+1)); done' >/dev/null 2>&1 &"
leaks=0; ok=0
for i in $(seq 1 150); do
  body=$(curl -s "$B/api/sessions/$SID/files/raw?path=sub/f.txt")
  case "$body" in SECRET*) leaks=$((leaks+1));; inside*) ok=$((ok+1));; esac
done
echo "      race: $ok reads served inside content, $leaks leaked"
check "race: no outside content served" "$leaks" "0"

# Workspace root itself replaced by a symlink: the boundary must not move with it.
dx "mv $W $W.real && ln -s /data/outside_dir $W"
check "swapped root: download blocked" "$(code "$B/api/sessions/$SID/files/raw?path=f.txt")" "400"
check "swapped root: listing blocked" "$(code "$B/api/sessions/$SID/files")" "400"
check "swapped root: zip has no outside content" "$(curl -s "$B/api/sessions/$SID/archive" | grep -c SECRET)" "0"
check "swapped root: upload blocked" "$(code -F "files=@/tmp/symlink_upload.txt" "$B/api/sessions/$SID/files")" "400"
check "swapped root: nothing written outside" "$(dx 'ls /data/outside_dir' | tr -d '\r')" "f.txt"
dx "rm $W && mv $W.real $W; rm -rf /data/outside_dir"

curl -s -o /dev/null -X DELETE "$B/api/sessions/$SID"; dx "rm -f /data/outside.txt; rm -rf /tmp/elsewhere"
echo "---- $pass passed, $fail failed"
[ "$fail" = 0 ]
