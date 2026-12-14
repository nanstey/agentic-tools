#!/usr/bin/env bash
# Report functions that exceed complexity thresholds, worst first.
# Usage: complexity.sh [--base REF] [--full] [--ccn N] [--nloc N] [--args N] [--all] [PATH...]
# Default scope: files changed since merge-base(BASE, HEAD): commits, staged, unstaged, untracked.
#   BASE defaults to origin/HEAD, then origin/main, main, master, else HEAD (uncommitted only).
#   PATH...    narrow the changed set to these files or folders
#   --full     ignore git state; analyze PATH... (or the whole repo) completely
#   --base REF compare against REF instead of the default base
#   --ccn N    cyclomatic complexity limit      (default 10)
#   --nloc N   lines of code per function limit (default 60)
#   --args N   parameter count limit            (default 5)
#   --all      list every function, not only violations
# Output: TSV  CCN  NLOC  PARAMS  FUNCTION  LOCATION  FLAGS   (header first; summary on stderr)
#   A file Lizard crashes or times out on is isolated and reported as a trailing stdout line:
#     # not measurable (tool error: <reason>): <path>
#   Env: COMPLEXITY_TIMEOUT (batch, default 600s), COMPLEXITY_FILE_TIMEOUT (isolation runs, default 60s).
# Exit: 0 analyzed (violations and not-measurable files are data, not failure), 2 bad usage, 3 Lizard unavailable.
set -uo pipefail

ccn=10 nloc=60 args=5 all=0 full=0 base="" paths=()
while [ $# -gt 0 ]; do
  case "$1" in
    --ccn)  [ $# -ge 2 ] || { echo "missing value for --ccn" >&2; exit 2; }; ccn="$2"; shift 2 ;;
    --nloc) [ $# -ge 2 ] || { echo "missing value for --nloc" >&2; exit 2; }; nloc="$2"; shift 2 ;;
    --args) [ $# -ge 2 ] || { echo "missing value for --args" >&2; exit 2; }; args="$2"; shift 2 ;;
    --base) [ $# -ge 2 ] || { echo "missing value for --base" >&2; exit 2; }; base="$2"; shift 2 ;;
    --all)  all=1; shift ;;
    --full) full=1; shift ;;
    -h|--help) sed -n 2,19p "$0"; exit 0 ;;
    -*) echo "unknown option: $1" >&2; exit 2 ;;
    *) paths+=("$1"); shift ;;
  esac
done

for v in "$ccn" "$nloc" "$args"; do
  case "$v" in ''|*[!0-9]*) echo "limits must be non-negative integers: $v" >&2; exit 2 ;; esac
done
if [ -n "$base" ]; then
  git rev-parse --verify -q "$base^{commit}" >/dev/null 2>&1 || { echo "unknown base ref: $base" >&2; exit 2; }
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! cmd="$("$here/resolve-lizard.sh")"; then
  echo "Lizard not found. Install: ./install.sh --tool lizard (or: pipx install lizard / uv tool install lizard)" >&2
  exit 3
fi

in_git=0
git rev-parse --is-inside-work-tree >/dev/null 2>&1 && in_git=1
if [ "$in_git" = 1 ]; then
  root="$(cd "$(git rev-parse --show-toplevel)" && pwd -P)"
  prefix="$(git rev-parse --show-prefix)"
else
  root="$(pwd -P)"
fi

if [ "$full" = 0 ] && [ "$in_git" = 1 ]; then
  if [ -z "$base" ]; then
    base=HEAD
    for c in "$(git symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null)" origin/main main master; do
      [ -n "$c" ] && git rev-parse --verify -q "$c^{commit}" >/dev/null && { base="$c"; break; }
    done
  fi
  if ! mb="$(git merge-base "$base" HEAD 2>/dev/null)"; then
    echo "warning: no merge-base with $base (shallow clone?); diffing against $base directly" >&2
    mb="$base"
  fi
  # Diff paths are root-relative; keep user paths relative to the caller.
  selected=()
  # while-read, not mapfile (Bash 3.2). Tracked diff and untracked lists are disjoint, so no sort/dedupe is needed.
  while IFS= read -r -d '' f; do
    [ -f "$root/$f" ] || continue
    if [ ${#paths[@]} -gt 0 ]; then
      keep=0
      for p in "${paths[@]}"; do
        rp="${p#./}"; [ "$rp" = . ] && rp=""
        case "$p" in
          /*)
            ap="$(python3 -I -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$p")"
            if [ "$ap" = "$root" ]; then rel=""
            elif [[ "$ap" == "$root"/* ]]; then rel="${ap#"$root"/}"
            else continue; fi ;;
          *) rel="$prefix$rp" ;;
        esac
        rel="${rel%/}"
        if [ -z "$rel" ] || [ "$f" = "$rel" ] || [[ "$f" == "$rel"/* ]]; then keep=1; break; fi
      done
      [ $keep = 1 ] || continue
    fi
    selected+=("$root/$f")
  done < <({ git diff -z --name-only --diff-filter=ACMR "$mb" -- ; git -C "$root" ls-files -z --others --exclude-standard; } 2>/dev/null)
  [ ${#selected[@]} -gt 0 ] || { echo "no changed files since ${mb:0:10} (base: $base)" >&2; echo -e "CCN\tNLOC\tPARAMS\tFUNCTION\tLOCATION\tFLAGS"; exit 0; }
  paths=("${selected[@]}")
elif [ ${#paths[@]} -eq 0 ]; then
  # Whole repository when inside git, else the current directory.
  if [ "$in_git" = 1 ]; then paths=("$(git rev-parse --show-toplevel)"); else paths=(.); fi
fi

# Run from the repository root so exclusion globs apply only to paths inside it.
lizard_paths=()
for p in "${paths[@]}"; do
  rel="$(python3 -I -c 'import os,sys; print(os.path.relpath(os.path.abspath(sys.argv[1]), sys.argv[2]))' "$p" "$root")"
  case "$rel" in -*) rel="./$rel" ;; esac # a leading dash would parse as an option
  lizard_paths+=("$rel")
done
read -r -a cmd_parts <<< "$cmd"
if ! "${cmd_parts[@]}" --version >/dev/null 2>&1; then
  echo "lizard failed to run: ${cmd}" >&2
  exit 3
fi
# Lizard 1.24.2 and 1.24.3 crash (IndexError in the JavaScript/TypeScript binding tracker) on valid TS/TSX.
# Fixed in 1.25.1. The per-file isolation below keeps a crash from sinking the run either way.
lz_version="$("${cmd_parts[@]}" --version 2>/dev/null | head -n 1)"
case "$lz_version" in
  1.24.2|1.24.3)
    echo "warning: Lizard $lz_version crashes on some TypeScript files (fixed in 1.25.1); upgrade with ./install.sh --tool lizard" >&2
    if [ "${COMPLEXITY_NO_FETCH:-0}" != 1 ] && command -v uvx >/dev/null 2>&1; then
      # Switch only when the pinned build actually runs (it may be offline); else keep the local one.
      if uvx --from lizard==1.25.1 lizard --version >/dev/null 2>&1; then
        cmd_parts=(uvx --from lizard==1.25.1 lizard)
      fi
    fi ;;
esac

lizard_out="$(mktemp)"
lizard_err="$(mktemp)"
lizard_try="$(mktemp)"
lizard_fail="$(mktemp)"
trap 'rm -f "$lizard_out" "$lizard_err" "$lizard_try" "$lizard_fail"' EXIT

to_cmd=()
if command -v timeout >/dev/null 2>&1; then to_cmd=(timeout); elif command -v gtimeout >/dev/null 2>&1; then to_cmd=(gtimeout); fi
batch_timeout="${COMPLEXITY_TIMEOUT:-600}"
file_timeout="${COMPLEXITY_FILE_TIMEOUT:-60}"

# run_lizard SECONDS PATH...: CSV goes to $lizard_try, stderr to $lizard_err.
run_lizard() {
  local secs="$1"; shift
  local t=()
  [ ${#to_cmd[@]} -gt 0 ] && t=("${to_cmd[0]}" -k 5 "$secs")
  (cd "$root" && ${t[@]+"${t[@]}"} "${cmd_parts[@]}" --csv \
    -x '*/node_modules/*' -x '*/vendor/*' -x '*/dist/*' -x '*/build/*' -x '*/.git/*' -x '*/target/*' \
    -x '*/__pycache__/*' -x '*.min.js' -x '*/.venv/*' "$@") >"$lizard_try" 2>"$lizard_err"
}

# measure PATH...: bisect a failing group down to the single files Lizard cannot handle.
# Records each as "not measurable (tool error: ...)" in $lizard_fail and keeps measuring the rest.
measure() {
  run_lizard "$file_timeout" "$@"
  local status=$?
  if [ $status -eq 0 ]; then cat "$lizard_try" >>"$lizard_out"; return; fi
  if [ $# -eq 1 ]; then
    local reason
    if [ $status -eq 124 ]; then reason="timeout after ${file_timeout}s"
    elif [ $status -eq 137 ]; then reason="killed (SIGKILL, likely timeout after ${file_timeout}s)"
    else reason="$(grep -v '^[[:space:]]*$' "$lizard_err" | tail -n 1 | cut -c1-160)"; fi
    reason="${reason//$'\n'/ }"
    printf '%s\0%s\0' "$1" "${reason:-exit $status}" >>"$lizard_fail"
    return
  fi
  local half=$(( $# / 2 ))
  measure "${@:1:half}"
  measure "${@:half+1}"
}

# Fast path: one batch run. Only a failure triggers file-by-file isolation.
if run_lizard "$batch_timeout" "${lizard_paths[@]}"; then
  cat "$lizard_try" >"$lizard_out"
else
  files=()
  while IFS= read -r -d '' f; do files+=("$f"); done < <(cd "$root" && find "${lizard_paths[@]}" \( -type f -o -type l \) \
    -not -path '*/node_modules/*' -not -path '*/vendor/*' -not -path '*/dist/*' -not -path '*/build/*' \
    -not -path '*/.git/*' -not -path '*/target/*' -not -path '*/__pycache__/*' -not -name '*.min.js' \
    -not -path '*/.venv/*' -print0 2>/dev/null)
  echo "warning: Lizard failed on the batch run; measuring files one at a time" >&2
  [ ${#files[@]} -gt 0 ] && measure "${files[@]}"
fi

# CSV columns: NLOC,CCN,token,PARAM,length,location,file,function,long_name,start,end
# No -l filter: Lizard auto-detects every language it supports. Exclude vendored/generated trees.
python3 -I -c '
import csv, sys, os
ccn_l, nloc_l, args_l, show_all = map(int, sys.argv[1:5])
rows = []
for r in csv.reader(sys.stdin):
    if len(r) < 10: continue
    try: nloc, ccn, par = int(r[0]), int(r[1]), int(r[3])
    except ValueError: continue
    flags = [n for n, bad in (("CCN", ccn > ccn_l), ("NLOC", nloc > nloc_l), ("ARGS", par > args_l)) if bad]
    if flags or show_all:
        f = os.path.relpath(r[6], sys.argv[5]) if os.path.isabs(r[6]) else os.path.normpath(r[6])
        rows.append((ccn, nloc, par, r[7], f"{f}:{r[9]}", ",".join(flags) or "-"))
rows.sort(key=lambda x: (-x[0], -x[1]))
print("CCN\tNLOC\tPARAMS\tFUNCTION\tLOCATION\tFLAGS")
for x in rows: print("\t".join(map(str, x)))
print(f"# {len(rows)} function(s) listed; limits CCN>{ccn_l} NLOC>{nloc_l} ARGS>{args_l}", file=sys.stderr)
' "$ccn" "$nloc" "$args" "$all" "$root" < "$lizard_out"
fmt_status=$?
if [ -s "$lizard_fail" ]; then
  n_fail=0
  while IFS= read -r -d '' f && IFS= read -r -d '' reason; do
    n_fail=$((n_fail + 1))
    f="${f//$'\n'/?}"; f="${f//$'\t'/?}"
    echo "# not measurable (tool error: $reason): ${f#./}"
  done <"$lizard_fail"
  echo "# $n_fail file(s) not measurable; record each in the report and continue" >&2
fi
exit "$fmt_status"
