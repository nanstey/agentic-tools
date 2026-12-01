#!/usr/bin/env bash
# Package patch definitions; sourcing this file performs no installation.

# pi-diff@0.9.3 catches native dynamic-import failures inside its factory, so
# jiti never retries those imports with Pi's host SDK aliases. Static imports
# let jiti supply the host modules without installing a duplicate SDK. Hoisting
# alone cannot fix this: Pi deliberately suppresses host peer installation.
install_diff_sdk_patch() {
  apply_package_patch "$1" patch-diff-sdk "$REPO_ROOT/harness/pi/patches/pi-diff-sdk-imports.patch" dist/index.js
}

# Idempotent literal patch of an installed third-party package file.
# Usage: patch_installed_file LABEL TARGET MARKER OLD NEW
# Skips (0) when TARGET is not installed yet, reports ok (0) when MARKER is
# already present, patches (0) when OLD occurs exactly once, and otherwise
# leaves the file untouched and returns 1 (also when python3 is missing).
patch_installed_file() {
  local label="$1" target="$2" marker="$3" old="$4" new="$5"
  if [ ! -f "$target" ]; then
    echo "  [$label] $target not installed yet, skipping (re-run install.sh after pi installs packages)"; return 0
  fi
  if grep -qF -- "$marker" "$target"; then
    echo "  [$label] -> $target (ok)"; return 0
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    echo "  [$label] python3 not found; $target NOT patched" >&2; return 1
  fi
  if PATCH_OLD="$old" PATCH_NEW="$new" python3 - "$target" <<'PY'
import os, sys
p = sys.argv[1]
s = open(p).read()
old, new = os.environ["PATCH_OLD"], os.environ["PATCH_NEW"]
if s.count(old) != 1:
    sys.exit(1)
open(p, "w").write(s.replace(old, new))
PY
  then
    echo "  [$label] -> $target (patched)"
  else
    echo "  [$label] upstream code changed; $target NOT patched. Update the patch in install.sh or drop it if upstream fixed this." >&2
    return 1
  fi
}

# pi-intercom@0.12.0's inbound trigger policy is configured by the harness, but
# its tool description does not explain that inbound messages trigger idle sessions.
# Keep the tool description aligned with harness/pi/extensions/pi-intercom/config.json.
install_intercom_wake_description_patch() {
  apply_package_patch "$1" patch-intercom-wake-idle "$REPO_ROOT/harness/pi/patches/pi-intercom-wake-idle.patch" index.ts
}

# pi-fallback-models@0.1.1 classifies Anthropic's "You're out of extra usage"
# 400 invalid_request_error as ignorable, so no fallback happens on the exact
# failure that motivated it. Add that phrase to its quota patterns. Remove once
# upstream recognizes it.
install_fallback_quota_patch() {
  patch_installed_file patch-fallback "$1" '|out of extra usage/i;' \
'|plan limit|no more (?:fast )?requests|billing/i;' \
'|plan limit|no more (?:fast )?requests|billing|out of extra usage/i;'
}

# pi-jev@0.7.0 builds its SDK client once and keeps a stale base URL, so a
# profile switch keeps billing the first profile's key and endpoint. It also reads
# only TYPESAFE_API_KEY (shared with Pi's native classifier). Apply
# harness/pi/patches/pi-jev.patch (a unified diff) to rebuild the client when the
# key or base URL changes and prefer PI_JEV_API_KEY. Remove once upstream does.
install_jev_client_patch() {
  apply_package_patch "$1" patch-jev-client "$REPO_ROOT/harness/pi/patches/pi-jev.patch" src/jev.ts
}

# pi-jev@0.7.0 assumes before_agent_start's event.prompt is a string. Custom-message
# runs can omit it, so classifyThinkingNeed throws "Cannot read properties of
# undefined (reading 'trim')". Apply harness/pi/patches/pi-jev-prompt-guard.patch.
# Kept separate from pi-jev.patch so machines that already applied that one still get this fix.
# Remove once upstream guards it.
install_jev_prompt_guard_patch() {
  apply_package_patch "$1" patch-jev-prompt-guard "$REPO_ROOT/harness/pi/patches/pi-jev-prompt-guard.patch" src/jev.ts
}

# pi-jev@0.7.0 classifies injected skill and context text as though the user
# wrote it. Route only user-owned text with conservative escalation and retain
# the user-selected thinking baseline. Keep this separate from prompt-guard.
install_jev_conservative_thinking_patch() {
  apply_package_patch "$1" patch-jev-conservative-thinking "$REPO_ROOT/harness/pi/patches/pi-jev-conservative-thinking.patch" src/thinking.ts
}

# pi-jev@0.7.0 otherwise enables automatic thinking in self-improvement workers
# and reflections. Disable only their router at construction so explicit or
# inherited thinking remains unchanged. Keep this separate from pi-jev.patch.
install_jev_self_improve_thinking_patch() {
  apply_package_patch "$1" patch-jev-self-improve-thinking "$REPO_ROOT/harness/pi/patches/pi-jev-self-improve-thinking.patch" extensions/index.ts
}

# @tintinweb/pi-subagents@0.22.1 resolves models fuzzily and lets Pi clamp
# thinking. The pinned patch requires non-null exact model/thinking for managed
# agents, checks authenticated availability, rejects
# profile pins/unsupported thinking before spawn, and records requested/initial/final choices.
install_tintinweb_subagents_strict_dispatch_patch() {
  local pkg="$1" version
  if [ ! -d "$pkg" ]; then
    echo "  [patch-tintinweb-subagents-strict-dispatch] $pkg not installed; managed agents remain disabled until pi installs and this patch applies" >&2
    return 1
  fi
  if [ ! -f "$pkg/package.json" ] || ! command -v python3 >/dev/null 2>&1; then
    echo "  [patch-tintinweb-subagents-strict-dispatch] $pkg cannot verify pinned package version" >&2
    return 1
  fi
  version="$(python3 - "$pkg/package.json" <<'PY'
import json, sys
try:
    print(json.load(open(sys.argv[1])).get("version", ""))
except Exception:
    pass
PY
)"
  if [ "$version" != "0.22.1" ]; then
    echo "  [patch-tintinweb-subagents-strict-dispatch] $pkg is version ${version:-unknown}, expected 0.22.1" >&2
    return 1
  fi
  # The following project-settings patch changes this file's strict-patch
  # context. Its marker proves the dependent patch applied after this one, but
  # only alongside independent strict-dispatch seams.
  if grep -qF 'function matchesManagedSecuritySetting(' "$pkg/src/index.ts"; then
    for marker in 'const MANAGED_AGENT_TYPES' 'function managedProjectSettingsError(' \
      'function resolveExactAvailableModel(' 'function managedThinkingError('; do
      if ! grep -qF "$marker" "$pkg/src/index.ts"; then
        echo "  [patch-tintinweb-subagents-strict-dispatch] strict dispatch markers are incomplete; $pkg NOT patched" >&2
        return 1
      fi
    done
    echo "  [patch-tintinweb-subagents-strict-dispatch] -> $pkg (ok)"
    return 0
  fi
  apply_package_patch_exact "$pkg" patch-tintinweb-subagents-strict-dispatch "$REPO_ROOT/harness/pi/patches/pi-subagents-strict-dispatch-0.22.1.patch" src/index.ts
}

# The extension otherwise saves complete UI snapshots to .pi/subagents.json.
# Apply after strict dispatch: it keeps project settings session-only and accepts
# its legacy disabled fallback spelling while retaining security-setting checks.
install_tintinweb_subagents_project_settings_patch() {
  local pkg="$1" version
  if [ ! -d "$pkg" ]; then
    echo "  [patch-tintinweb-subagents-project-settings] $pkg not installed; managed agents remain disabled until pi installs and this patch applies" >&2
    return 1
  fi
  if [ ! -f "$pkg/package.json" ] || ! command -v python3 >/dev/null 2>&1; then
    echo "  [patch-tintinweb-subagents-project-settings] $pkg cannot verify pinned package version" >&2
    return 1
  fi
  if [ ! -f "$pkg/src/settings.ts" ]; then
    echo "  [patch-tintinweb-subagents-project-settings] $pkg is missing src/settings.ts" >&2
    return 1
  fi
  version="$(python3 - "$pkg/package.json" <<'PY'
import json, sys
try:
    print(json.load(open(sys.argv[1])).get("version", ""))
except Exception:
    pass
PY
)"
  if [ "$version" != "0.22.1" ]; then
    echo "  [patch-tintinweb-subagents-project-settings] $pkg is version ${version:-unknown}, expected 0.22.1" >&2
    return 1
  fi
  apply_package_patch_exact "$pkg" patch-tintinweb-subagents-project-settings "$REPO_ROOT/harness/pi/patches/pi-subagents-project-settings-0.22.1.patch" src/index.ts
}

# Managed subagents must run synchronously. Apply after strict dispatch and
# project-settings because its exact source context includes both patches.
install_tintinweb_subagents_foreground_only_patch() {
  local pkg="$1" version
  if [ ! -d "$pkg" ]; then
    echo "  [patch-tintinweb-subagents-foreground-only] $pkg not installed; managed agents remain disabled until pi installs and this patch applies" >&2
    return 1
  fi
  if [ ! -f "$pkg/package.json" ] || ! command -v python3 >/dev/null 2>&1; then
    echo "  [patch-tintinweb-subagents-foreground-only] $pkg cannot verify pinned package version" >&2
    return 1
  fi
  version="$(python3 - "$pkg/package.json" <<'PY'
import json, sys
try:
    print(json.load(open(sys.argv[1])).get("version", ""))
except Exception:
    pass
PY
)"
  if [ "$version" != "0.22.1" ]; then
    echo "  [patch-tintinweb-subagents-foreground-only] $pkg is version ${version:-unknown}, expected 0.22.1" >&2
    return 1
  fi
  if grep -qF 'function foregroundOnlyAgentRequestError(' "$pkg/src/index.ts"; then
    for marker in 'function matchesManagedSecuritySetting(' 'const runInBackground = false;' \
      'Managed subagent policy requires foreground execution' \
      'provenance: modelProvenance(record.invocation),'; do
      if ! grep -qF "$marker" "$pkg/src/index.ts"; then
        echo "  [patch-tintinweb-subagents-foreground-only] foreground-only markers are incomplete; $pkg NOT patched" >&2
        return 1
      fi
    done
    # Markers provide a clear error, but the exact reverse dry-run below is
    # authoritative so a tampered applied patch cannot pass as installed.
  fi
  apply_package_patch_exact "$pkg" patch-tintinweb-subagents-foreground-only "$REPO_ROOT/harness/pi/patches/pi-subagents-foreground-only-0.22.1.patch" src/index.ts
}

# Ctrl+B and the conversation viewer's `b` can otherwise detach an already
# foreground invocation. Apply only after the foreground-only patch. This is a
# separate patch so installations that already have the prior patch upgrade safely.
install_tintinweb_subagents_foreground_handoff_patch() {
  local pkg="$1" version
  if [ ! -d "$pkg" ]; then
    echo "  [patch-tintinweb-subagents-foreground-handoff] $pkg not installed; managed agents remain disabled until pi installs and this patch applies" >&2
    return 1
  fi
  if [ ! -f "$pkg/package.json" ] || ! command -v python3 >/dev/null 2>&1; then
    echo "  [patch-tintinweb-subagents-foreground-handoff] $pkg cannot verify pinned package version" >&2
    return 1
  fi
  version="$(python3 - "$pkg/package.json" <<'PY'
import json, sys
try:
    print(json.load(open(sys.argv[1])).get("version", ""))
except Exception:
    pass
PY
)"
  if [ "$version" != "0.22.1" ]; then
    echo "  [patch-tintinweb-subagents-foreground-handoff] $pkg is version ${version:-unknown}, expected 0.22.1" >&2
    return 1
  fi
  if grep -qF 'function sendForegroundToBackground(_ids: Iterable<string>): number {' "$pkg/src/index.ts"; then
    for marker in 'return 0;' 'fgResult = await manager.spawnAndWait(' 'backgroundHint: false,'; do
      if ! grep -qF "$marker" "$pkg/src/index.ts"; then
        echo "  [patch-tintinweb-subagents-foreground-handoff] foreground handoff markers are incomplete; $pkg NOT patched" >&2
        return 1
      fi
    done
    for forbidden in 'foregroundHandoffs.set(' 'const handedOff =' 'if (fgResult === undefined) return backgroundResult('; do
      if grep -qF "$forbidden" "$pkg/src/index.ts"; then
        echo "  [patch-tintinweb-subagents-foreground-handoff] foreground handoff markers are unsafe; $pkg NOT patched" >&2
        return 1
      fi
    done
  fi
  apply_package_patch_exact "$pkg" patch-tintinweb-subagents-foreground-handoff "$REPO_ROOT/harness/pi/patches/pi-subagents-foreground-handoff-0.22.1.patch" src/index.ts
}

apply_package_patch() {
  local pkg="$1" label="$2" patch_file="$3" entry="$4"
  if [ ! -f "$pkg/$entry" ]; then
    echo "  [$label] $pkg not installed yet, skipping (re-run install.sh after pi installs packages)"; return 0
  fi
  if ! command -v patch >/dev/null 2>&1; then
    echo "  [$label] patch not found; $pkg NOT patched" >&2; return 1
  fi
  if patch -R -p1 -s -f --dry-run -d "$pkg" <"$patch_file" >/dev/null 2>&1; then
    echo "  [$label] -> $pkg (ok)"; return 0
  fi
  # Dry-run first: a multi-hunk patch can otherwise fail halfway and leave the package half-patched.
  if patch -p1 -s -f --dry-run -d "$pkg" <"$patch_file" >/dev/null 2>&1 \
    && patch -p1 -s -f -d "$pkg" <"$patch_file" >/dev/null 2>&1; then
    echo "  [$label] -> $pkg (patched)"
  else
    echo "  [$label] upstream code changed; $pkg NOT patched. Update $patch_file or drop it if upstream fixed this." >&2
    return 1
  fi
}

# Candidate policy patches must not apply with fuzzy context: strict dispatch is
# a security boundary, so a nearby upstream block is not an acceptable match.
apply_package_patch_exact() {
  local pkg="$1" label="$2" patch_file="$3" entry="$4"
  if [ ! -f "$pkg/$entry" ]; then
    echo "  [$label] $pkg not installed yet, skipping (re-run install.sh after pi installs packages)"; return 0
  fi
  if ! command -v patch >/dev/null 2>&1; then
    echo "  [$label] patch not found; $pkg NOT patched" >&2; return 1
  fi
  if patch -R -p1 -s -f --fuzz=0 --dry-run -d "$pkg" <"$patch_file" >/dev/null 2>&1; then
    echo "  [$label] -> $pkg (ok)"; return 0
  fi
  if patch -p1 -s -f --fuzz=0 --dry-run -d "$pkg" <"$patch_file" >/dev/null 2>&1 \
    && patch -p1 -s -f --fuzz=0 -d "$pkg" <"$patch_file" >/dev/null 2>&1; then
    echo "  [$label] -> $pkg (patched)"
  else
    echo "  [$label] upstream code changed; $pkg NOT patched. Update $patch_file or drop it if upstream fixed this." >&2
    return 1
  fi
}
