#!/usr/bin/env bash
# Resolve a working playwright-cli invocation and print it.
# Exit 3 (printing nothing) when no candidate can run successfully.
set -uo pipefail

if command -v playwright-cli >/dev/null 2>&1 && playwright-cli --version >/dev/null 2>&1; then
  printf '%s\n' "playwright-cli"
  exit 0
fi

if npx --no-install playwright cli --version >/dev/null 2>&1; then
  printf '%s\n' "npx playwright cli"
  exit 0
fi

# A mise shim can resolve to the wrong Node installation. Prefer a working
# directly installed binary over that shim; the output is consumed as $PW.
shopt -s nullglob
for candidate in "${HOME}/.local/share/mise/installs/node/"*/bin/playwright-cli; do
  if [[ "$candidate" != *[[:space:]]* && -x "$candidate" ]] && "$candidate" --version >/dev/null 2>&1; then
    printf '%s\n' "$candidate"
    exit 0
  fi
done

exit 3
