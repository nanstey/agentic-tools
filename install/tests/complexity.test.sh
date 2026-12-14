#!/usr/bin/env bash
# Offline check: complexity.sh isolates files a measuring tool crashes or hangs on instead of failing the run.
set -euo pipefail
REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
SCRIPT="$REPO/skills/code-quality/complexity/scripts/complexity.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# --- Stub Lizard: crashes on files containing CRASH, hangs on HANG, else emits one CSV row.
mkdir -p "$tmp/bin" "$tmp/proj"
cat > "$tmp/bin/lizard" <<'STUB'
#!/usr/bin/env bash
[ "${1:-}" = "--version" ] && { echo 1.99.0; exit 0; }
files=()
skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in --csv) ;; -x) skip=1 ;; -*) ;; *) files+=("$a") ;; esac
done
expanded=()
for f in "${files[@]}"; do
  if [ -d "$f" ]; then while IFS= read -r g; do expanded+=("$g"); done < <(find "$f" -type f | sort); else expanded+=("$f"); fi
done
for f in "${expanded[@]}"; do
  [ -f "$f" ] || continue
  grep -q HANG "$f" && sleep 30
  if grep -q CRASH "$f"; then
    echo "Traceback (most recent call last):" >&2
    echo "IndexError: list index out of range" >&2
    exit 1
  fi
  echo "1,2,5,1,1,\"fn@1-1@$f\",\"$f\",\"fn\",\"fn()\",1,1"
done
STUB
chmod +x "$tmp/bin/lizard"
export COMPLEXITY_FILE_TIMEOUT=1
cd "$tmp/proj"
git init -q
mkdir src
for n in a b c d e; do echo "ok $n" > "src/$n.ts"; done
echo CRASH > src/bad.ts
echo CRASH > src/bad2.tsx
echo HANG > src/slow.ts

out="$(PATH="$tmp/bin:$PATH" COMPLEXITY_NO_FETCH=1 COMPLEXITY_FILE_TIMEOUT=1 bash "$SCRIPT" --full --all src 2>"$tmp/err")" \
  || fail "stub run exited $? (a crash on single files must not fail the run)"
for n in a b c d e; do grep -q "src/$n.ts:1" <<<"$out" || fail "src/$n.ts was not measured"; done
grep -q '^# not measurable (tool error: IndexError: list index out of range): src/bad.ts$' <<<"$out" || fail "missing bad.ts record: $out"
grep -q '^# not measurable (tool error: IndexError: list index out of range): src/bad2.tsx$' <<<"$out" || fail "missing bad2.tsx record"
grep -q '^# not measurable (tool error: timeout after 1s): src/slow.ts$' <<<"$out" || fail "missing timeout record"
grep -q "3 file(s) not measurable" "$tmp/err" || fail "missing stderr summary"

# A crash on an untracked root-level file whose name starts with a dash must still be isolated.
git add -A >/dev/null; git -c user.email=t@t -c user.name=t commit -qm base
echo CRASH > ./-dash.ts
out="$(PATH="$tmp/bin:$PATH" COMPLEXITY_NO_FETCH=1 bash "$SCRIPT" 2>/dev/null)" || fail "dash-file run exited $?"
grep -q '^# not measurable (tool error: IndexError: list index out of range): -dash.ts$' <<<"$out" || fail "dash file not isolated: $out"
rm -f ./-dash.ts

# A symlinked source file survives isolation (find must not drop it).
ln -s a.ts src/link.ts
echo CRASH > src/bad.ts
out="$(PATH="$tmp/bin:$PATH" COMPLEXITY_NO_FETCH=1 bash "$SCRIPT" --full --all src 2>/dev/null)" || fail "symlink run exited $?"
grep -q 'src/link.ts:1' <<<"$out" || fail "symlinked file was dropped: $out"
rm -f src/link.ts

# A tab and a newline in a file name must not corrupt the record or the count.
printf 'CRASH\n' > "$(printf 'src/we\tird.ts')"
out="$(PATH="$tmp/bin:$PATH" COMPLEXITY_NO_FETCH=1 bash "$SCRIPT" --full --all src 2>"$tmp/err")" || fail "tab-name run exited $?"
grep -q 'tool error: IndexError: list index out of range): src/we?ird.ts$' <<<"$out" || fail "tab name mangled: $out"
rm -f src/we*ird.ts

# All files measurable: no not-measurable lines.
rm src/bad.ts src/bad2.tsx src/slow.ts
out="$(PATH="$tmp/bin:$PATH" COMPLEXITY_NO_FETCH=1 bash "$SCRIPT" --full --all src 2>/dev/null)"
grep -q 'not measurable' <<<"$out" && fail "clean run reported unmeasurable files"

# A Lizard that cannot run at all is still exit 3.
cat > "$tmp/bin/lizard" <<'STUB'
#!/usr/bin/env bash
exit 1
STUB
set +e
PATH="$tmp/bin:$PATH" COMPLEXITY_NO_FETCH=1 bash "$SCRIPT" --full src >/dev/null 2>&1
status=$?
set -e
[ "$status" = 3 ] || fail "broken Lizard returned $status, expected 3"

# --- Real Lizard on the TypeScript file that crashed 1.24.2/1.24.3: must exit 0 either way.
if command -v lizard >/dev/null 2>&1; then
  mkdir -p "$tmp/real"
  cp "$REPO/install/tests/fixtures/lizard-indexerror.ts" "$tmp/real/"
  (cd "$tmp/real" && git init -q && COMPLEXITY_NO_FETCH=1 bash "$SCRIPT" --full --all . >"$tmp/real.out" 2>/dev/null) \
    || fail "real Lizard run on the crash fixture exited nonzero"
  grep -q '^CCN' "$tmp/real.out" || fail "real run printed no header"
fi
echo "ok: complexity isolation tests passed"
