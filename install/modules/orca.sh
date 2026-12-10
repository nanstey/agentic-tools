#!/usr/bin/env bash
# Definitions only; initialized and called by main.sh.

# Plugin keys installed on the Orca host, one per line.
orca_installed_plugins() {
  orca plugin list --json 2>/dev/null | python3 -c '
import json, sys
for p in json.load(sys.stdin).get("result", {}).get("plugins", []):
    print(p["pluginKey"])'
}

# Read Orca's approval_required JSON on stdin and print "ok <fingerprint>" when the
# offered access equals EXPECTED ("<execution> [capability ...]"), else
# "mismatch <offered access>".
orca_match_grants() {
  python3 -c '
import json, sys
expected = sys.argv[1].split()
d = json.load(sys.stdin)["error"]["data"]
g = d["grants"]
caps = sorted(c if isinstance(c, str) else str(c.get("id") or c.get("name") or json.dumps(c, sort_keys=True)) for c in g.get("capabilities", []))
offered = [g["execution"]] + caps
if offered[0] == expected[0] and offered[1:] == sorted(expected[1:]):
    print("ok", d["approvalFingerprint"])
else:
    print("mismatch", " ".join(offered))' "$1"
}

# Run "orca plugin install|update TARGET". On approval_required (exit 3), approve
# only when the offered access matches EXPECTED.
orca_plugin_apply() {
  local verb="$1" target="$2" expected="$3" out rc=0 verdict
  out="$(orca plugin "$verb" "$target" --json 2>/dev/null)" || rc=$?
  [ "$rc" -eq 3 ] || return "$rc"
  verdict="$(orca_match_grants "$expected" <<<"$out")" || return 1
  case "$verdict" in
    "ok "*) orca plugin "$verb" "$target" --json --approve "${verdict#ok }" >/dev/null 2>&1 ;;
    *)
      echo "  [orca-plugins] $target needs review: offered access '${verdict#mismatch }' differs from manifest '$expected'" >&2
      return 1 ;;
  esac
}

# Install or update each plugin in a manifest through Orca's own CLI. A ./path
# source is resolved against the repository root and installed as a folder.
# Installed catalog plugins are updated only when ORCA_PLUGINS_UPDATE=1.
install_orca_plugin_manifest() {
  local manifest="$1" line source expected have target verb done_=0 failed=0
  if ! command -v orca >/dev/null 2>&1; then
    echo "  [orca-plugins] orca not on PATH, skipping"; return
  fi
  if [ ! -f "$manifest" ]; then
    echo "  [orca-plugins] no source $manifest, skipping"; return
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    echo "  [orca-plugins] python3 is required to read Orca's JSON output" >&2; return 1
  fi
  if ! have="$(orca_installed_plugins)"; then
    echo "  [orca-plugins] Orca is not reachable (is it running?), skipping"; return
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"; line="${line%%#*}"
    read -r source expected <<<"$line"
    [ -n "$source" ] || continue
    if [ -z "$expected" ]; then
      echo "  [orca-plugins] $source: manifest line needs an execution level" >&2; failed=$((failed+1)); continue
    fi
    target="$source"; verb=install
    case "$source" in ./*) target="$REPO_ROOT/${source#./}" ;; esac
    if [ "$target" = "$source" ] && grep -qxF "$source" <<<"$have"; then
      # Updating fetches from Git (about 30 s per plugin), so it is opt-in.
      if [ "${ORCA_PLUGINS_UPDATE:-0}" != 1 ]; then done_=$((done_+1)); continue; fi
      verb=update
    fi
    if orca_plugin_apply "$verb" "$target" "$expected"; then
      done_=$((done_+1))
    else
      echo "  [orca-plugins] failed to $verb $source" >&2; failed=$((failed+1))
    fi
  done < "$manifest"
  echo "  [orca-plugins] -> $manifest ($done_ current, $failed failed)"
  [ "$failed" -eq 0 ]
}
