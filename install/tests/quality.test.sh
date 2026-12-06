#!/usr/bin/env bash
# Offline smoke tests for the repository quality CLIs.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO"
for file in scripts/quality/*.sh; do bash -n "$file"; done
scope="$(bash -c 'source scripts/quality/lib.sh; quality_files')"
if grep -E '(^|/)(\.plans|node_modules|fixtures|vendor|dist|build|target)(/|$)' <<<"$scope"; then
  echo 'FAIL: excluded paths are present in quality scope' >&2; exit 1
fi
if grep -F 'scripts/quality/tests/fixtures/' <<<"$scope"; then
  echo 'FAIL: quality fixture entered source scope' >&2; exit 1
fi
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
bash scripts/quality/lint.sh --baseline "$tmp/baseline.json" --write-baseline >/dev/null
bash scripts/quality/lint.sh --blocking --baseline "$tmp/baseline.json" >/dev/null
if (source scripts/quality/lib.sh && quality_lizard >/dev/null 2>&1); then
  bash scripts/quality/complexity.sh --baseline "$tmp/baseline.json" --write-baseline --tsv "$tmp/complexity.tsv" >/dev/null 2>&1
  python3 -I - "$tmp/baseline.json" <<'PY'
import json, pathlib, sys
path = pathlib.Path(sys.argv[1])
data = json.loads(path.read_text())
if "complexity" not in data:
    raise SystemExit("complexity CLI did not write its baseline")
data["complexity"] = {key: 0 for key in data["complexity"]}
path.write_text(json.dumps(data))
PY
  if bash scripts/quality/complexity.sh --blocking --baseline "$tmp/baseline.json" >/dev/null 2>&1; then
    echo 'FAIL: blocking mode accepted findings above baseline' >&2; exit 1
  fi
else
  bash scripts/quality/complexity.sh --blocking --baseline "$tmp/baseline.json" >/dev/null
  if bash scripts/quality/complexity.sh --require-tools >/dev/null 2>&1; then
    echo 'FAIL: --require-tools accepted a missing Lizard installation' >&2; exit 1
  else
    status=$?
    [[ $status == 3 ]] || { echo "FAIL: required-tool error returned $status, expected 3" >&2; exit 1; }
  fi
fi
[[ -s "$tmp/baseline.json" ]]
printf 'ok: quality CLI smoke tests passed\n'
