#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/home/.local/share/mise/installs/node/node-26/bin"

cat >"$tmp/home/.local/share/mise/installs/node/node-26/bin/playwright-cli" <<'STUB'
#!/usr/bin/env bash
[[ "${1:-}" == --version ]] || exit 1
printf '1.0.0\n'
STUB
chmod +x "$tmp/home/.local/share/mise/installs/node/node-26/bin/playwright-cli"

cat >"$tmp/bin/playwright-cli" <<'STUB'
#!/usr/bin/env bash
[[ "${1:-}" == --version ]] || exit 1
printf '1.0.0\n'
STUB
chmod +x "$tmp/bin/playwright-cli"
result="$(PATH="$tmp/bin:/usr/bin:/bin" HOME="$tmp/home" bash "$script_dir/resolve-tool.sh")"
[[ "$result" == playwright-cli ]] || { printf 'expected playwright-cli, got %s\n' "$result" >&2; exit 1; }

cat >"$tmp/bin/playwright-cli" <<'STUB'
#!/usr/bin/env bash
echo 'playwright-cli is not provided by the active node' >&2
exit 1
STUB
chmod +x "$tmp/bin/playwright-cli"
cat >"$tmp/bin/npx" <<'STUB'
#!/usr/bin/env bash
[[ "$*" == '--no-install playwright cli --version' ]] || exit 1
exit 0
STUB
chmod +x "$tmp/bin/npx"
result="$(PATH="$tmp/bin:/usr/bin:/bin" HOME="$tmp/home" bash "$script_dir/resolve-tool.sh")"
[[ "$result" == 'npx playwright cli' ]] || { printf 'expected npx invocation, got %s\n' "$result" >&2; exit 1; }

cat >"$tmp/bin/npx" <<'STUB'
#!/usr/bin/env bash
exit 1
STUB
chmod +x "$tmp/bin/npx"
result="$(PATH="$tmp/bin:/usr/bin:/bin" HOME="$tmp/home" bash "$script_dir/resolve-tool.sh")"
expected="$tmp/home/.local/share/mise/installs/node/node-26/bin/playwright-cli"
[[ "$result" == "$expected" ]] || { printf 'expected %s, got %s\n' "$expected" "$result" >&2; exit 1; }

rm "$tmp/home/.local/share/mise/installs/node/node-26/bin/playwright-cli"
if PATH="$tmp/bin:/usr/bin:/bin" HOME="$tmp/home" bash "$script_dir/resolve-tool.sh" >"$tmp/output"; then
  echo 'expected resolver failure when all candidates fail' >&2
  exit 1
else
  status=$?
  [[ $status -eq 3 ]] || { printf 'expected exit 3, got %s\n' "$status" >&2; exit 1; }
  [[ ! -s "$tmp/output" ]] || { echo 'expected no output on failure' >&2; exit 1; }
fi

printf 'resolve-tool tests passed\n'
