#!/usr/bin/env bash
# Offline tests for the self-improvement loop plumbing. No models, worktrees or
# PRs: pi-improve runs with PI_BIN=/bin/true in a temp PI_CODING_AGENT_DIR.
# Usage: harness/pi/tests/pi-improve.test.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
P="$REPO/harness/pi/bin/pi-improve"
FIX="$HERE/fixtures/seeded-defect.jsonl"
BRIEF="brief text that is long enough to pass the minimum length requirement of eighty characters total"
pass=0; fail=0
ok() { pass=$((pass+1)); echo "ok   $1"; }
bad() { fail=$((fail+1)); echo "FAIL $1"; }
check() { local name=$1; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }
fails() { local name=$1; shift; if "$@" >/dev/null 2>&1; then bad "$name"; else ok "$name"; fi; }

new_env() {
  SB=$(mktemp -d)
  export PI_CODING_AGENT_DIR=$SB/agent AGENTIC_TOOLS_REPO=$REPO PI_BIN=/bin/true PI_IMPROVE_NO_ORCA=1
  unset PI_SELF_IMPROVE_CHILD PI_SELF_IMPROVE_RUN PI_SELF_IMPROVE_ROOT PI_SELF_IMPROVE_HEADLESS PI_IMPROVE_DRY_RUN PI_SELF_IMPROVE PI_IMPROVE_REVIEWER_MODEL
  # Never reach the real System One API from tests.
  unset TYPESAFE_API_KEY TYPESAFE_BASE_URL AGENTIC_TOOLS_JEV_MODEL AGENTIC_TOOLS_SYSTEM_ONE
  mkdir -p "$PI_CODING_AGENT_DIR/self-improve"
}

# static
check "node --check pi-improve" node --check "$P"
check "bash -n install.sh" bash -n "$REPO/install.sh"
check "fixture is valid jsonl" bash -c "jq -e . '$FIX' >/dev/null"
REFLECT_PROMPT="$REPO/harness/pi/prompts/reflect.md"
check "reflect prompt advertises guidance" grep -Fq 'argument-hint: "[report.json | session.jsonl] [guidance...]"' "$REFLECT_PROMPT"
check "reflect prompt preserves all arguments" grep -Fq 'Arguments: `$@`.' "$REFLECT_PROMPT"
fails "reflect prompt no longer uses only the first argument as input" grep -Fq 'Input: `$1`.' "$REFLECT_PROMPT"

# digest
new_env
out=$("$P" digest "$FIX" 2>&1)
echo "$out" | grep -q "changelog-fmt" && ok "digest shows the failing command" || bad "digest shows the failing command"
echo "$out" | grep -q "1 errors\|1 error" && ok "digest counts errors" || bad "digest counts errors"
fails "digest rejects unknown option" "$P" digest "$FIX" --bogus
fails "digest rejects option missing value" "$P" digest "$FIX" --max-chars

# start: dry run, slug, reviewer family
new_env
dry=$(echo "$BRIEF" | "$P" start My-Slug --dry-run 2>&1)
echo "$dry" | jq -e '.slug=="my-slug" and .branch=="self-improve-my-slug"' >/dev/null && ok "start --dry-run normalizes slug" || bad "start --dry-run normalizes slug"
echo "$dry" | jq -e '.reviewer|startswith("anthropic/")' >/dev/null && ok "default reviewer is opposite family" || bad "default reviewer is opposite family"
[ -z "$(ls "$PI_CODING_AGENT_DIR/self-improve/runs" 2>/dev/null)" ] && ok "dry-run writes no run record" || bad "dry-run writes no run record"
fails "same-family reviewer rejected" bash -c "echo '$BRIEF' | PI_IMPROVE_REVIEWER_MODEL=anthropic/x '$P' start a --model anthropic/y --dry-run"
fails "routed same-family reviewer rejected" bash -c "echo '$BRIEF' | PI_IMPROVE_REVIEWER_MODEL=openrouter/anthropic/claude-opus-5-5 '$P' start a --model anthropic/y --dry-run"
fails "unqualified model rejected" bash -c "echo '$BRIEF' | '$P' start a --model gpt --dry-run"
fails "empty brief rejected" bash -c "echo '' | '$P' start a --dry-run"
fails "worker cannot start work without a user request" bash -c "echo '$BRIEF' | PI_SELF_IMPROVE_CHILD=worker '$P' start a --dry-run"
requested=$(echo "$BRIEF" | PI_SELF_IMPROVE_CHILD=worker "$P" start user-requested --user-requested "Start an improvement for the reported issue" --dry-run 2>&1)
echo "$requested" | jq -e '.slug=="user-requested" and .userRequested=="Start an improvement for the reported issue"' >/dev/null && ok "worker starts a user-requested job" || bad "worker starts a user-requested job"
git clone -q "$REPO" "$SB/repo"
git -C "$SB/repo" branch -f main HEAD
git -C "$SB/repo" update-ref refs/remotes/origin/main HEAD
git -C "$SB/repo" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
export AGENTIC_TOOLS_REPO="$SB/repo"
mkdir -p "$PI_CODING_AGENT_DIR/self-improve/runs"
printf '%s\n' '{"kind":"worker","parent":"another-worker","root":"worker-run","slug":"existing","state":"started"}' > "$PI_CODING_AGENT_DIR/self-improve/runs/existing.json"
cap=$(echo "$BRIEF" | PI_SELF_IMPROVE_CHILD=worker PI_SELF_IMPROVE_RUN=worker-run PI_IMPROVE_MAX_WORKERS=1 "$P" start a --user-requested "Start an improvement for the reported issue" 2>&1)
echo "$cap" | grep -Fq "worker cap reached" && ok "worker user request still obeys the root cap" || bad "worker user request still obeys the root cap"
rm -rf "$PI_CODING_AGENT_DIR/self-improve/runs"
mkdir -p "$PI_CODING_AGENT_DIR/self-improve/runs"
printf '%s\n' '{"id":"worker-run","kind":"worker","parent":"manual","root":"manual","userRequested":"Earlier request","slug":"first","state":"started"}' > "$PI_CODING_AGENT_DIR/self-improve/runs/parent.json"
recursion=$(echo "$BRIEF" | PI_SELF_IMPROVE_CHILD=worker PI_SELF_IMPROVE_RUN=worker-run "$P" start child --user-requested "Start another improvement" 2>&1)
echo "$recursion" | grep -Fq "cannot start another follow-up" && ok "user-requested follow-up cannot recurse" || bad "user-requested follow-up cannot recurse"
rm -rf "$PI_CODING_AGENT_DIR/self-improve/runs"
mkdir -p "$PI_CODING_AGENT_DIR/self-improve/runs"
printf '%s\n' '{"id":"worker-run","kind":"worker","parent":"manual","root":"manual","slug":"first","state":"started"}' > "$PI_CODING_AGENT_DIR/self-improve/runs/parent.json"
printf '%s\n' '{"id":"child-run","kind":"worker","parent":"worker-run","root":"worker-run","userRequested":"First request","slug":"child","state":"started"}' > "$PI_CODING_AGENT_DIR/self-improve/runs/child.json"
direct=$(echo "$BRIEF" | PI_SELF_IMPROVE_CHILD=worker PI_SELF_IMPROVE_RUN=worker-run "$P" start second --user-requested "Start another improvement" 2>&1)
echo "$direct" | grep -Fq "only one direct user-requested follow-up" && ok "manual worker has one direct follow-up" || bad "manual worker has one direct follow-up"
fails "worker cannot force a user request" bash -c "echo '$BRIEF' | PI_SELF_IMPROVE_CHILD=worker '$P' start a --user-requested 'Start an improvement for the reported issue' --force --dry-run"
fails "headless worker cannot use a user request" bash -c "echo '$BRIEF' | PI_SELF_IMPROVE_CHILD=worker PI_SELF_IMPROVE_HEADLESS=1 '$P' start a --user-requested 'Start an improvement for the reported issue' --dry-run"
fails "user-requested needs an instruction" bash -c "echo '$BRIEF' | PI_SELF_IMPROVE_CHILD=worker '$P' start a --user-requested --dry-run"
fails "user-requested rejects multiple lines" bash -c "echo '$BRIEF' | PI_SELF_IMPROVE_CHILD=worker '$P' start a --user-requested $'one\\ntwo' --dry-run"
fails "user-requested rejects overlong instructions" bash -c "echo '$BRIEF' | PI_SELF_IMPROVE_CHILD=worker '$P' start a --user-requested \"\$(printf 'x%.0s' {1..281})\" --dry-run"
new_env
git clone -q "$REPO" "$SB/repo"
git -C "$SB/repo" branch -f main HEAD
git -C "$SB/repo" update-ref refs/remotes/origin/main HEAD
git -C "$SB/repo" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
export AGENTIC_TOOLS_REPO="$SB/repo"
record=$(echo "$BRIEF" | PI_SELF_IMPROVE_CHILD=worker "$P" start recorded-request --user-requested "Start an improvement for the reported issue" 2>&1)
brief=$(echo "$record" | jq -r '.brief')
echo "$record" | jq -e '.userRequested=="Start an improvement for the reported issue"' >/dev/null && ok "run record stores a user request" || bad "run record stores a user request"
grep -Fq -- '- user-requested instruction: "Start an improvement for the reported issue"' "$brief" && ok "generated brief stores a user request" || bad "generated brief stores a user request"

# explicit repo override is authoritative
new_env
fails "AGENTIC_TOOLS_REPO that is not a repo is an error, not a fallback" env AGENTIC_TOOLS_REPO=/nonexistent bash -c "echo '$BRIEF' | '$P' start a"
SCR=$(mktemp -d); git -C "$SCR" init -q -b main
echo "$BRIEF" | env AGENTIC_TOOLS_REPO=$SCR "$P" start a --dry-run 2>&1 | grep -q "cannot locate\|not a git" && bad "override to a bare git repo is accepted" || ok "override to any git repo is accepted"

# kill switch
new_env
touch "$PI_CODING_AGENT_DIR/self-improve/disabled"
fails "disabled file blocks start" bash -c "echo '$BRIEF' | '$P' start a --dry-run"
fails "disabled file blocks reflect" "$P" reflect "$FIX"
rm "$PI_CODING_AGENT_DIR/self-improve/disabled"
fails "PI_SELF_IMPROVE=0 blocks reflect" env PI_SELF_IMPROVE=0 "$P" reflect "$FIX"

# reflect: dedupe and concurrent cap (PI_BIN=/bin/true so the launch is a no-op)
new_env
export PI_IMPROVE_MAX_REFLECTIONS_PER_DAY=3
for i in 1 2 3 4 5 6 7 8; do echo "{\"n\":$i}" > "$SB/s$i.json"; done
for i in 1 2 3 4 5 6 7 8; do ( "$P" reflect "$SB/s$i.json" >/dev/null 2>&1; echo $? > "$SB/x$i" ) & done
wait
started=$(cat "$SB"/x* | grep -c '^0$')
records=$(ls "$PI_CODING_AGENT_DIR/self-improve/runs"/*.json 2>/dev/null | wc -l)
[ "$started" = 3 ] && [ "$records" = 3 ] && ok "8 concurrent reflects stop at the cap of 3" || bad "8 concurrent reflects stop at the cap of 3 (started=$started records=$records)"
[ ! -d "$PI_CODING_AGENT_DIR/self-improve/lock" ] && ok "lock released" || bad "lock released"
unset PI_IMPROVE_MAX_REFLECTIONS_PER_DAY
new_env
"$P" reflect "$SB/none.json" >/dev/null 2>&1; echo '{}' > "$SB/d.json"
"$P" reflect "$SB/d.json" >/dev/null 2>&1
fails "same session reflected twice is refused" "$P" reflect "$SB/d.json"
check "--force repeats a reflection" "$P" reflect "$SB/d.json" --force

# reflect: System One scope gate against a local stub endpoint (never the network).
# The stub answers p=0.05 for summaries containing OUTSIDE, HTTP 500 for ERROR,
# a malformed answer for MALFORMED, else p=0.9, and logs one line per request.
new_env
STUB_LOG=$SB/stub-requests.log
node -e '
const http = require("node:http"), fs = require("node:fs");
const [portFile, log] = process.argv.slice(1);
http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const b = JSON.parse(body);
    fs.appendFileSync(log, JSON.stringify({ url: req.url, auth: req.headers.authorization, model: b.model, state: b.state }) + "\n");
    const s = b.state.report.summary;
    if (s.includes("ERROR")) { res.writeHead(500); return res.end("{}"); }
    const noul = s.includes("MALFORMED") ? "high" : s.includes("OUTSIDE") ? 0.05 : 0.9;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: "jev-stub", answers: { inScope: { type: "noul", noul } } }));
  });
}).listen(0, "127.0.0.1", function () { fs.writeFileSync(portFile, String(this.address().port)); });
' "$SB/stub-port" "$STUB_LOG" &
STUB_PID=$!
for _ in $(seq 50); do [ -s "$SB/stub-port" ] && break; sleep 0.1; done
export TYPESAFE_API_KEY=test-key TYPESAFE_BASE_URL="http://127.0.0.1:$(cat "$SB/stub-port")" PI_IMPROVE_MAX_REFLECTIONS_PER_DAY=1
RUNS="$PI_CODING_AGENT_DIR/self-improve/runs"
report() { # report <file> <summary>...
  local f=$1; shift
  printf '%s\n' "$@" | jq -R '{category:"other",summary:.}' | jq -s '{entries:.}' > "$f"
}
requests() { [ -f "$STUB_LOG" ] && wc -l < "$STUB_LOG" || echo 0; }
state_of() { jq -r --arg i "$1" 'select(.input==$i)|.state' "$RUNS"/*.json 2>/dev/null; }

report "$SB/out.json" "OUTSIDE quota error" "OUTSIDE user project bug"
skip=$("$P" reflect "$SB/out.json" 2>&1); code=$?
[ "$code" = 0 ] && echo "$skip" | grep -Fq "reflection skipped (out of scope)" && ok "out-of-scope report exits 0 with a skip message" || bad "out-of-scope report exits 0 with a skip message ($code: $skip)"
[ "$(state_of "$SB/out.json")" = skipped-scope ] && ok "skip writes a skipped-scope run record" || bad "skip writes a skipped-scope run record"
jq -s -e --arg i "$SB/out.json" 'map(select(.input==$i))[0].scope | .question=="harness-scope-v1" and .threshold==0.15 and (.entries|map(.p))==[0.05,0.05]' "$RUNS"/*.json >/dev/null && ok "skip record stores question version and probabilities" || bad "skip record stores question version and probabilities"
[ "$(requests)" = 2 ] && ok "one System One request per report entry" || bad "one System One request per report entry ($(requests))"
jq -s -e 'all(.[]; .url=="/v1/systemone" and .auth=="Bearer test-key" and .model=="jev-latest" and (.state.report|has("category") and has("summary")))' "$STUB_LOG" >/dev/null && ok "request shape matches the System One contract" || bad "request shape matches the System One contract"
dry=$("$P" reflect "$SB/out.json" --dry-run 2>&1)
echo "$dry" | jq -e '.dryRun and .state=="skipped-scope"' >/dev/null && [ "$(ls "$RUNS" | wc -l)" = 1 ] && ok "dry-run reports a skip without a record" || bad "dry-run reports a skip without a record"

report "$SB/in.json" "OUTSIDE provider outage" "skill told the agent to run a removed command"
check "a report with one in-scope entry starts (skips do not count against the cap of 1)" "$P" reflect "$SB/in.json"
[ "$(state_of "$SB/in.json")" = started ] && ok "in-scope reflection record is started" || bad "in-scope reflection record is started"
jq -s -e --arg i "$SB/in.json" 'map(select(.input==$i))[0].scope.skip==false' "$RUNS"/*.json >/dev/null && ok "started record keeps the scope answers" || bad "started record keeps the scope answers"

export PI_IMPROVE_MAX_REFLECTIONS_PER_DAY=10
report "$SB/err.json" "OUTSIDE quota error" "ERROR"
check "System One error falls through to the reflection" "$P" reflect "$SB/err.json"
report "$SB/bad.json" "OUTSIDE quota error" "MALFORMED"
check "malformed answer falls through to the reflection" "$P" reflect "$SB/bad.json"
before=$(requests)
report "$SB/forced.json" "OUTSIDE quota error"
check "--force bypasses the scope gate" "$P" reflect "$SB/forced.json" --force
report "$SB/nokey.json" "OUTSIDE quota error"
check "no TYPESAFE_API_KEY starts the reflection" env -u TYPESAFE_API_KEY "$P" reflect "$SB/nokey.json"
report "$SB/off.json" "OUTSIDE quota error"
check "AGENTIC_TOOLS_SYSTEM_ONE=0 starts the reflection" env AGENTIC_TOOLS_SYSTEM_ONE=0 "$P" reflect "$SB/off.json"
check "session log bypasses the scope gate" "$P" reflect "$FIX"
[ "$(requests)" = "$before" ] && ok "bypasses make no System One request" || bad "bypasses make no System One request"
report "$SB/out.json" "skill told the agent to run a removed command"
check "a skipped source is not deduped: a later in-scope report starts" "$P" reflect "$SB/out.json"
kill "$STUB_PID" 2>/dev/null; wait "$STUB_PID" 2>/dev/null
report "$SB/down.json" "OUTSIDE quota error"
check "unreachable endpoint starts the reflection" "$P" reflect "$SB/down.json"
unset TYPESAFE_API_KEY TYPESAFE_BASE_URL PI_IMPROVE_MAX_REFLECTIONS_PER_DAY

# sandboxed install is idempotent
SBH=$(mktemp -d)
# The installer targets Pi only when its agent dir exists or `pi` is on PATH.
mkdir -p "$SBH/.pi/agent"
first=$(HOME=$SBH PI_CODING_AGENT_DIR=$SBH/.pi/agent bash "$REPO/install.sh" 2>&1)
second=$(HOME=$SBH PI_CODING_AGENT_DIR=$SBH/.pi/agent bash "$REPO/install.sh" 2>&1)
for f in self-improve.json extensions/self-improve.ts bin/pi-improve prompts/reflect.md prompts/improve.md self-improve/repo; do
  [ -e "$SBH/.pi/agent/$f" ] && ok "install provides $f" || bad "install provides $f"
done
[ -x "$SBH/.local/bin/pi-improve" ] && ok "install links pi-improve into ~/.local/bin" || bad "install links pi-improve into ~/.local/bin"
main=$(dirname "$(cd "$REPO" && git rev-parse --path-format=absolute --git-common-dir)")
[ "$(cat "$SBH/.pi/agent/self-improve/repo" 2>/dev/null)" = "$main" ] && ok "install records the main checkout path" || bad "install records the main checkout path"
diff <(echo "$first" | grep -c "self-improve") <(echo "$second" | grep -c "self-improve") >/dev/null && ok "second install reports same self-improve lines" || bad "second install reports same self-improve lines"

echo; echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
