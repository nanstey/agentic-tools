#!/usr/bin/env bash
# Run lightweight offline syntax, shell, Python, and JSON checks.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./scripts/quality/lib.sh
source "$here/lib.sh"
blocking="$(quality_blocking)" require_tools=0 writing=0 tsv=""
while (($#)); do
  case "$1" in
    --blocking) blocking=1; shift ;;
    --require-tools) require_tools=1; shift ;;
    --write-baseline) writing=1; shift ;;
    --baseline) (($# > 1)) || { echo 'missing value for --baseline' >&2; exit 2; }; QUALITY_BASELINE="$2"; shift 2 ;;
    --tsv) (($# > 1)) || { echo 'missing value for --tsv' >&2; exit 2; }; tsv="$2"; shift 2 ;;
    -h|--help) echo 'Usage: lint.sh [--blocking] [--require-tools] [--write-baseline] [--baseline FILE] [--tsv FILE]'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
mapfile -t files < <(quality_files)
sh_files=() py_files=() js_files=()
for f in "${files[@]}"; do case "$f" in *.sh) sh_files+=("$QUALITY_ROOT/$f");; *.py) py_files+=("$QUALITY_ROOT/$f");; *.js|*.mjs) js_files+=("$QUALITY_ROOT/$f");; esac; done
json_files=()
while IFS= read -r f; do [[ -n "$f" ]] && json_files+=("$QUALITY_ROOT/$f"); done < <(git -C "$QUALITY_ROOT" ls-files --cached --others --exclude-standard -- '*.json' | python3 -I -c 'import sys; print("".join(p for p in sys.stdin if not any(x in p.split("/") for x in ("node_modules", "vendor", "dist", "build", ".plans", "fixtures"))))')
counts=(bash_syntax=0 javascript_syntax=0 shellcheck=0 ruff=0 json=0)
missing=()
for f in "${sh_files[@]}"; do if ! bash -n "$f" 2>/dev/null; then counts[0]="bash_syntax=$(( ${counts[0]#*=} + 1 ))"; fi; done
for f in "${js_files[@]}"; do if ! node --check "$f" >/dev/null 2>&1; then counts[1]="javascript_syntax=$(( ${counts[1]#*=} + 1 ))"; fi; done
if ((${#sh_files[@]})); then
  if command -v shellcheck >/dev/null 2>&1; then
    out="$(mktemp)"; shellcheck -f json "${sh_files[@]}" >"$out" || true
    counts[2]="shellcheck=$(python3 -I -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$out")"; rm -f "$out"
  else echo 'skipped: shellcheck not installed'; counts[2]='shellcheck=null'; missing+=(shellcheck); fi
fi
if ((${#py_files[@]})); then
  if command -v ruff >/dev/null 2>&1; then
    out="$(mktemp)"; ruff check --output-format=json "${py_files[@]}" >"$out" || true
    counts[3]="ruff=$(python3 -I -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$out")"; rm -f "$out"
  else echo 'skipped: Ruff not installed'; counts[3]='ruff=null'; missing+=(ruff); fi
fi
if ((${#json_files[@]})); then
  for f in "${json_files[@]}"; do if ! python3 -I -m json.tool "$f" >/dev/null 2>&1; then counts[4]="json=$(( ${counts[4]#*=} + 1 ))"; fi; done
fi
((${#missing[@]} == 0)) || ((require_tools == 0)) || { echo "required tools missing: ${missing[*]}" >&2; exit 3; }
for item in "${counts[@]}"; do key="${item%%=*}"; value="${item#*=}"; printf '%s: %s\n' "$key" "$value"; done
if [[ -n "$tsv" ]]; then printf 'tool\tfindings\n' >"$tsv"; for item in "${counts[@]}"; do printf '%s\n' "${item/=/$'\t'}" >>"$tsv"; done; fi
if ((writing)); then
  python3 -I - "$QUALITY_BASELINE" "${counts[@]}" <<'PY'
import json, pathlib, sys
p=pathlib.Path(sys.argv[1]); data=json.loads(p.read_text()) if p.exists() else {}
updates={k:(None if v == "null" else int(v)) for k,v in (x.split("=",1) for x in sys.argv[2:])}
data["lint"]={**data.get("lint", {}), **{k:v for k,v in updates.items() if v is not None}}
p.write_text(json.dumps(data,indent=2)+"\n")
PY
  echo "baseline written: $QUALITY_BASELINE"; exit 0
fi
python3 -I - "$QUALITY_BASELINE" "$blocking" "${counts[@]}" <<'PY'
import json,pathlib,sys
p=pathlib.Path(sys.argv[1]); blocking=sys.argv[2]=="1"
try: old=json.loads(p.read_text()).get("lint",{})
except (OSError,ValueError): old={}
above=[]
for item in sys.argv[3:]:
 k,v=item.split("=",1); baseline=old.get(k)
 print(f"baseline {k}: {baseline if baseline is not None else 'not set'}")
 if baseline is not None and v != "null" and int(v)>baseline: above.append(k)
if blocking and above: print("blocking: lint findings exceed baseline: "+", ".join(above)); raise SystemExit(1)
PY
