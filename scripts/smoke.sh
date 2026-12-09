#!/usr/bin/env bash
# API-level checks that spend no model tokens; run against a live instance.
# Usage: scripts/smoke.sh [base_url]
set -u
B="${1:-http://localhost:8080}"
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1 (expected $3, got $2)"; fail=$((fail+1)); fi; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

check "health endpoint ok" "$(curl -s "$B/api/health" | grep -o '"ok":true')" '"ok":true'
SID=$(curl -s -X POST "$B/api/sessions" -H 'content-type: application/json' -d '{"title":"smoke"}' | sed -E 's/.*"id":"([^"]+)".*/\1/')
check "create session" "${#SID}" "36"
check "empty message rejected" "$(code -X POST "$B/api/sessions/$SID/messages" -H 'content-type: application/json' -d '{"text":"  "}')" "400"
check "invalid session id rejected" "$(code "$B/api/sessions/not-a-uuid")" "400"
check "unknown session 404" "$(code "$B/api/sessions/00000000-0000-0000-0000-000000000000")" "404"
printf 'hello\n' > /tmp/smoke_upload.txt
check "upload file" "$(code -F "files=@/tmp/smoke_upload.txt" "$B/api/sessions/$SID/files")" "201"
check "uploaded file listed" "$(curl -s "$B/api/sessions/$SID/files" | grep -o 'uploads/smoke_upload.txt' | head -1)" "uploads/smoke_upload.txt"
check "download uploaded file" "$(curl -s "$B/api/sessions/$SID/files/raw?path=uploads/smoke_upload.txt")" "hello"
check "path traversal blocked" "$(code "$B/api/sessions/$SID/files/raw?path=../session.json")" "400"
check "path traversal blocked (abs)" "$(code "$B/api/sessions/$SID/files/raw?path=/etc/passwd")" "400"
check "zip archive" "$(curl -s "$B/api/sessions/$SID/archive" | head -c 2)" "PK"
check "cancel when idle" "$(curl -s -X POST "$B/api/sessions/$SID/cancel")" '{"cancelled":false}'
check "rename session" "$(curl -s -X PATCH "$B/api/sessions/$SID" -H 'content-type: application/json' -d '{"title":"renamed"}' | grep -o '"title":"renamed"')" '"title":"renamed"'
check "delete session" "$(code -X DELETE "$B/api/sessions/$SID")" "204"
check "deleted session gone" "$(code "$B/api/sessions/$SID")" "404"
echo "---- $pass passed, $fail failed"
[ "$fail" = 0 ]
