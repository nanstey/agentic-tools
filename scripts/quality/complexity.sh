#!/usr/bin/env bash
# Report complexity metrics and compare findings with the committed ratchet.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./scripts/quality/lib.sh
source "$here/lib.sh"
base="" blocking="$(quality_blocking)" require_tools=0 write_baseline=0 tsv=""
ccn=10 nloc=60 args=5 file_lines=500
while (($#)); do
  case "$1" in
    --full) base=""; shift ;;
    --base) (($# > 1)) || { echo 'missing value for --base' >&2; exit 2; }; base="$2"; shift 2 ;;
    --ccn|--nloc|--args|--file-lines)
      (($# > 1)) || { echo "missing value for $1" >&2; exit 2; }
      [[ "$2" =~ ^[0-9]+$ ]] || { echo "threshold must be a non-negative integer: $2" >&2; exit 2; }
      case "$1" in --ccn) ccn="$2";; --nloc) nloc="$2";; --args) args="$2";; --file-lines) file_lines="$2";; esac
      shift 2 ;;
    --blocking) blocking=1; shift ;;
    --require-tools) require_tools=1; shift ;;
    --write-baseline) write_baseline=1; shift ;;
    --tsv) (($# > 1)) || { echo 'missing value for --tsv' >&2; exit 2; }; tsv="$2"; shift 2 ;;
    --baseline) (($# > 1)) || { echo 'missing value for --baseline' >&2; exit 2; }; QUALITY_BASELINE="$2"; shift 2 ;;
    -h|--help) echo 'Usage: complexity.sh [--full|--base REF] [--ccn N] [--nloc N] [--args N] [--file-lines N] [--blocking] [--require-tools] [--write-baseline] [--baseline FILE] [--tsv FILE]'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
mapfile -t files < <(quality_files "$base")
if ((${#files[@]} == 0)); then echo 'scope: 0 source files'; exit 0; fi
if ! lizard_cmd="$(quality_lizard 2>/dev/null)"; then
  echo 'skipped: Lizard not installed'
  ((require_tools == 0)) || exit 3
  exit 0
fi
lizard_parts=(); read -r -a lizard_parts <<< "$lizard_cmd"
ts_files=() py_files=()
for f in "${files[@]}"; do
  case "$f" in *.ts|*.js|*.mjs) ts_files+=("$f");; *.py) py_files+=("$f");; esac
done
biome="$QUALITY_ROOT/node_modules/.bin/biome"
oxlint="$QUALITY_ROOT/node_modules/.bin/oxlint"
missing=()
for tool in biome oxlint complexipy ruff; do
  case "$tool" in
    biome) [[ -x "$biome" ]] || missing+=(biome) ;;
    oxlint) [[ -x "$oxlint" ]] || missing+=(oxlint) ;;
    *) command -v "$tool" >/dev/null 2>&1 || missing+=("$tool") ;;
  esac
done
if ((${#missing[@]})) && ((require_tools)); then echo "required tools missing: ${missing[*]}" >&2; exit 3; fi
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
if (cd "$QUALITY_ROOT" && "${lizard_parts[@]}" --csv -x '*/node_modules/*' -x '*/vendor/*' -x '*/dist/*' -x '*/build/*' -x '*/.git/*' -x '*/target/*' -x '*/__pycache__/*' -x '*/.venv/*' "${files[@]}") >"$tmp/lizard.csv"; then :; else echo 'Lizard analysis failed' >&2; exit 3; fi
if [[ -x "$biome" && ${#ts_files[@]} -gt 0 ]]; then
  (cd "$QUALITY_ROOT" && "$biome" lint --config-path "$here/biome.json" --only=lint/complexity/noExcessiveCognitiveComplexity --reporter=json "${ts_files[@]}") >"$tmp/biome.json" 2>"$tmp/biome.err" || [[ $? == 1 ]]
else echo 'skipped: Biome unavailable or no JS/TS source'; fi
if [[ -x "$oxlint" && ${#ts_files[@]} -gt 0 ]]; then
  (cd "$QUALITY_ROOT" && "$oxlint" -A all -D eslint/max-depth --format=json "${ts_files[@]}") >"$tmp/oxlint.json" 2>"$tmp/oxlint.err" || [[ $? == 1 ]]
else echo 'skipped: Oxlint unavailable or no JS/TS source'; fi
if command -v complexipy >/dev/null 2>&1 && ((${#py_files[@]})); then
  (cd "$QUALITY_ROOT" && complexipy --quiet --output-format json --output "$tmp/complexipy.json" --max-complexity-allowed 15 "${py_files[@]}") || [[ $? == 1 ]] || { echo 'Complexipy analysis failed' >&2; exit 3; }
else echo 'skipped: Complexipy unavailable or no Python source'; fi
if command -v ruff >/dev/null 2>&1 && ((${#py_files[@]})); then
  (cd "$QUALITY_ROOT" && ruff check --preview --select PLR1702 --config 'lint.pylint.max-nested-blocks = 4' --output-format json "${py_files[@]}") >"$tmp/ruff.json" || [[ $? == 1 ]]
else echo 'skipped: Ruff nesting rule unavailable or no Python source'; fi
QUALITY_FILES="$(printf '%s\n' "${files[@]}")" python3 -I - "$QUALITY_ROOT" "$tmp" "$QUALITY_BASELINE" "$blocking" "$write_baseline" "$tsv" "$ccn" "$nloc" "$args" "$file_lines" <<'PY'
import csv, json, os, pathlib, sys
root, reports, baseline = map(pathlib.Path, sys.argv[1:4])
blocking, writing = sys.argv[4] == "1", sys.argv[5] == "1"
tsv = sys.argv[6]
ccn_limit, nloc_limit, args_limit, file_limit = map(int, sys.argv[7:])
files = os.environ["QUALITY_FILES"].splitlines()
counts = {"ccn": 0, "nloc": 0, "params": 0, "file_lines": 0,
          "cognitive_js": None, "cognitive_python": None, "nesting_js": None, "nesting_python": None}
rows = []
with (reports / "lizard.csv").open(newline="") as stream:
    for row in csv.reader(stream):
        if len(row) < 10:
            continue
        try: nloc, ccn, params = int(row[0]), int(row[1]), int(row[3])
        except ValueError: continue
        flags = [k for k, hit in (("ccn", ccn > ccn_limit), ("nloc", nloc > nloc_limit), ("params", params > args_limit)) if hit]
        for flag in flags: counts[flag] += 1
        location = f"{os.path.relpath(row[6], root) if os.path.isabs(row[6]) else row[6]}:{row[9]}"
        rows.append((ccn, nloc, params, row[7], location, ",".join(flags) or "-"))
def load(name, default=None):
    try: return json.loads((reports / name).read_text())
    except (OSError, ValueError): return default
biome = load("biome.json")
if biome is not None:
    counts["cognitive_js"] = sum(d.get("category") == "lint/complexity/noExcessiveCognitiveComplexity" for d in biome.get("diagnostics", []))
oxlint = load("oxlint.json")
if oxlint is not None:
    counts["nesting_js"] = sum(d.get("code") == "eslint(max-depth)" for d in oxlint.get("diagnostics", []))
complexipy = load("complexipy.json")
if complexipy is not None:
    counts["cognitive_python"] = sum(int(d.get("complexity", 0)) > 15 for d in complexipy)
ruff = load("ruff.json")
if ruff is not None:
    counts["nesting_python"] = sum(d.get("code") == "PLR1702" for d in ruff)
for name in files:
    try:
        if sum(1 for _ in (root / name).open(errors="replace")) > file_limit: counts["file_lines"] += 1
    except OSError: pass
print(f"scope: {len(files)} source files")
for name, count in counts.items(): print(f"{name}: {count if count is not None else 'not measured'}")
print("npath: deferred (no maintained NPath tool for JS/TS, Python, or shell)")
rows.sort(key=lambda row: (-row[0], -row[1], row[4]))
print("top Lizard findings:")
for ccn, nloc, params, function, location, flags in [r for r in rows if r[5] != "-"][:20]:
    print(f"  {location} {function} CCN={ccn} NLOC={nloc} params={params} [{flags}]")
if tsv:
    with open(tsv, "w", newline="") as stream:
        writer = csv.writer(stream, delimiter="\t")
        writer.writerow(("metric", "findings"))
        writer.writerows(counts.items())
        writer.writerow(("npath", "deferred"))
if writing:
    data = json.loads(baseline.read_text()) if baseline.exists() else {}
    data["complexity"] = {**data.get("complexity", {}), **{key: value for key, value in counts.items() if value is not None}}
    baseline.write_text(json.dumps(data, indent=2) + "\n")
    print(f"baseline written: {baseline}")
    raise SystemExit(0)
try: old = json.loads(baseline.read_text()).get("complexity", {})
except (OSError, ValueError): old = {}
above = []
for key, count in counts.items():
    value = old.get(key)
    print(f"baseline {key}: {value if value is not None else 'not set'}")
    if count is not None and value is not None and count > value: above.append(key)
if blocking and above:
    print("blocking: findings exceed baseline: " + ", ".join(above))
    raise SystemExit(1)
PY
