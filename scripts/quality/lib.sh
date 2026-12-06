#!/usr/bin/env bash
# Shared scope and policy for repository quality checks.
set -euo pipefail

QUALITY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
QUALITY_ROOT="$(git -C "$QUALITY_DIR" rev-parse --show-toplevel 2>/dev/null || pwd)"
QUALITY_BASELINE="${QUALITY_BASELINE:-$QUALITY_DIR/baseline.json}"

quality_blocking() {
  local value="${QUALITY_BLOCKING:-0}"
  if [[ "$value" != 0 && "$value" != 1 ]]; then
    echo "QUALITY_BLOCKING must be 0 or 1 (got: $value)" >&2
    return 2
  fi
  printf '%s\n' "$value"
}

quality_files() {
  local base="${1:-}"
  if [[ -n "$base" ]]; then
    git -C "$QUALITY_ROOT" rev-parse --verify -q "$base^{commit}" >/dev/null || {
      echo "unknown base ref: $base" >&2
      return 2
    }
    git -C "$QUALITY_ROOT" diff --name-only --diff-filter=ACMR "$base...HEAD" --
    git -C "$QUALITY_ROOT" diff --name-only --diff-filter=ACMR --
    git -C "$QUALITY_ROOT" ls-files --others --exclude-standard
  else
    git -C "$QUALITY_ROOT" ls-files
  fi | python3 -I -c '
import sys
allowed = (".ts", ".mjs", ".js", ".sh", ".py")
excluded_parts = {".plans", "node_modules", "vendor", "dist", "build", ".git", "target", "__pycache__", ".venv"}
seen = set()
for raw in sys.stdin:
    path = raw.rstrip("\n")
    parts = path.split("/")
    if not path.endswith(allowed) or any(part in excluded_parts for part in parts):
        continue
    if ".patch" in path or ".min." in path or "fixtures" in parts or "reports" in parts:
        continue
    if path not in seen:
        seen.add(path)
        print(path)
'
}

quality_lizard() {
  local resolver="$QUALITY_ROOT/skills/code-quality/complexity/scripts/resolve-lizard.sh"
  COMPLEXITY_NO_FETCH="${COMPLEXITY_NO_FETCH:-1}" "$resolver"
}
