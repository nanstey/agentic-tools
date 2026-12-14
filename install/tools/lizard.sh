#!/usr/bin/env bash
# Tool: lizard
# Description: Cyclomatic complexity, function length, and parameter count for many languages
# Upstream: https://github.com/terryyin/lizard
# Installation from repository root: ./install.sh --tool lizard
# Verification: lizard --version

set -euo pipefail

show_usage() {
  cat <<EOF
Install from the repository root:
  ./install.sh --tool lizard

Internal adapter interface:
Usage: $0 [check|install|uninstall]

Tool: lizard
Code complexity analyzer used by the complexity skill.

Commands:
  check       Verify if lizard is installed
  install     Install or upgrade lizard
  uninstall   Uninstall lizard

Prerequisites:
  - uv, pipx, or Python 3 with pip

EOF
}

# Lizard 1.24.2 and 1.24.3 crash with IndexError on valid TypeScript/TSX (fixed in 1.25.1).
LIZARD_MIN_VERSION="1.25.1"
LIZARD_MIN_SPEC="lizard>=$LIZARD_MIN_VERSION"

# True when $1 is a version at or above $LIZARD_MIN_VERSION.
version_ok() {
  python3 -I -c '
import re, sys
def parse(v):
    m = re.match(r"^(\d+(?:\.\d+)*)", v.strip())
    return tuple(int(x) for x in m.group(1).split(".")) if m else None
have, need = parse(sys.argv[1]), parse(sys.argv[2])
sys.exit(0 if have and have >= need else 1)' "$1" "$LIZARD_MIN_VERSION" 2>/dev/null
}

check_installed() {
  if command -v lizard >/dev/null 2>&1; then
    local version
    version="$(lizard --version 2>/dev/null | head -n 1 || true)"
    if ! version_ok "$version"; then
      echo "✗ lizard ${version:-failed to run}: need $LIZARD_MIN_VERSION or newer (older builds crash on some TypeScript)"
      return 1
    fi
    echo "✓ lizard is installed ($version)"
    return 0
  fi
  echo "✗ lizard is not installed"
  return 1
}

install_tool() {
  echo "Installing lizard..."
  if command -v uv >/dev/null 2>&1; then
    uv tool install --upgrade "$LIZARD_MIN_SPEC" || { echo "✗ Failed to install lizard"; return 1; }
  elif command -v pipx >/dev/null 2>&1; then
    pipx install --force "$LIZARD_MIN_SPEC" || { echo "✗ Failed to install lizard"; return 1; }
  elif command -v pip3 >/dev/null 2>&1; then
    pip3 install --user --upgrade "$LIZARD_MIN_SPEC" || { echo "✗ Failed to install lizard"; return 1; }
  else
    echo "✗ Error: none of uv, pipx, or pip3 is available."
    return 1
  fi
  if check_installed; then
    echo "✓ lizard installation complete"
    return 0
  fi
  echo "✗ lizard installation verification failed (check that the install directory is on PATH)"
  return 1
}

uninstall_tool() {
  echo "Uninstalling lizard..."
  if command -v uv >/dev/null 2>&1 && uv tool list 2>/dev/null | grep -q '^lizard'; then
    uv tool uninstall lizard
  elif command -v pipx >/dev/null 2>&1 && pipx list 2>/dev/null | grep -q lizard; then
    pipx uninstall lizard
  elif command -v pip3 >/dev/null 2>&1; then
    pip3 uninstall -y lizard
  else
    echo "✗ Error: none of uv, pipx, or pip3 is available"
    return 1
  fi
  echo "✓ lizard uninstalled"
}

if [ $# -eq 0 ]; then show_usage; exit 0; fi
case "${1:-}" in
  check) check_installed ;;
  install) install_tool ;;
  uninstall) uninstall_tool ;;
  *) show_usage; exit 1 ;;
esac
