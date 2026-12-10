#!/usr/bin/env bash
# Initialize context before loading helpers, as in the root installer.

install_usage() {
  cat <<EOF
Usage: $0 [--tools | --tool TOOL | --help]

With no arguments, install skills, agents and harness configuration, then report tool status.

Options:
  --tools      Run normal installation, install all tools, then report status
  --tool TOOL  Run normal installation, install one tool, then report status
  --help       Show this help without installation or checks

Use exactly one action. Tool names also accept underscores, such as gh_stack.
TOOLS_SKIP and TOOLS_INTERACTIVE pass through to the tools CLI.

Examples from the repository root:
  ./install.sh
  ./install.sh --tools
  ./install.sh --tool gh
EOF
}

install_main() {
  local action= tool= tools_installer= tool_status=0
  if [ "$#" -gt 0 ]; then
    case "$1" in
      --help|--tools)
        if [ "$#" -ne 1 ]; then
          echo "install.sh: $1 must be used alone" >&2
          return 1
        fi
        if [ "$1" = --help ]; then install_usage; return 0; fi
        action=all
        ;;
      --tool)
        if [ "$#" -ne 2 ] || [ -z "$2" ]; then
          echo "install.sh: --tool requires exactly one nonempty tool name" >&2
          return 1
        fi
        action=one; tool="$2"
        ;;
      *)
        echo "install.sh: invalid arguments. Use --help for usage." >&2
        return 1
        ;;
    esac
    tools_installer="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/tools/install.sh"
    if [ "$action" = one ]; then
      bash "$tools_installer" --validate "$tool" >&2 || return 1
    fi
  fi

  REPO_ROOT="$(cd "$(git -C "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" rev-parse --show-toplevel 2>/dev/null || echo "$PWD")" && pwd)"

  # Load machine-local installer environment when the calling shell did not
  # already provide the key. The git-ignored file accepts shell assignments.
  if [ -z "${TYPESAFE_API_KEY:-}" ] && [ -f "$REPO_ROOT/.env" ]; then
    set -a
    # shellcheck disable=SC1091
    . "$REPO_ROOT/.env"
    set +a
  fi
  PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
  DURABLE_HOME="${DURABLE_HOME:-$HOME/.pi/durable}"
  DURABLE_VENDOR_PAIR="$DURABLE_HOME/vendor::$REPO_ROOT/harness/durable/vendor"

  # Each harness declares: name | detect_dir | binaries | type:dir;type:dir;...
  # A harness installs only the artifact types it lists. Add a "type:dir" pair to
  # teach a harness about a new type; add a row to support a new harness.
  # A dir may be a glob (e.g. one skills dir per profile): it expands to
  # every existing match, so a single pair can fan out to many destinations.
  HARNESSES=(
    "claude|$HOME/.claude|claude|skills:$HOME/.claude/skills;prune-dangling:$HOME/.claude/agents"
    "pi|$PI_AGENT_DIR|pi|skills:$PI_AGENT_DIR/skills;config:$PI_AGENT_DIR::$REPO_ROOT/harness/pi;config:$PI_AGENT_DIR/extensions::$REPO_ROOT/harness/pi/extensions;config:$PI_AGENT_DIR/bin::$REPO_ROOT/harness/pi/bin;config:$PI_AGENT_DIR/prompts::$REPO_ROOT/harness/pi/prompts;config:$PI_AGENT_DIR/extensions/pi-extensions-i18n::$REPO_ROOT/harness/pi/extensions/pi-extensions-i18n;config:$PI_AGENT_DIR/intercom::$REPO_ROOT/harness/pi/extensions/pi-intercom;hoist:$PI_AGENT_DIR/npm::$REPO_ROOT/harness/pi/settings.json;remove-retired-delegation:$PI_AGENT_DIR;remove-retired-lite-subagents:$PI_AGENT_DIR;vendor-git:$PI_AGENT_DIR/vendor::$REPO_ROOT/harness/pi/vendor;patch-tintinweb-subagents-strict-dispatch:$PI_AGENT_DIR/npm/node_modules/@tintinweb/pi-subagents;patch-tintinweb-subagents-project-settings:$PI_AGENT_DIR/npm/node_modules/@tintinweb/pi-subagents;patch-tintinweb-subagents-foreground-only:$PI_AGENT_DIR/npm/node_modules/@tintinweb/pi-subagents;patch-tintinweb-subagents-foreground-handoff:$PI_AGENT_DIR/npm/node_modules/@tintinweb/pi-subagents;pi-agents:$PI_AGENT_DIR/agents;patch-diff-sdk:$PI_AGENT_DIR/npm/node_modules/@heyhuynhgiabuu/pi-diff;patch-fallback:$PI_AGENT_DIR/npm/node_modules/pi-fallback-models/src/extension.ts;patch-jev-client:$PI_AGENT_DIR/npm/node_modules/pi-jev;patch-jev-prompt-guard:$PI_AGENT_DIR/npm/node_modules/pi-jev;patch-jev-conservative-thinking:$PI_AGENT_DIR/npm/node_modules/pi-jev;patch-jev-self-improve-thinking:$PI_AGENT_DIR/npm/node_modules/pi-jev;patch-intercom-wake-idle:$PI_AGENT_DIR/npm/node_modules/pi-intercom"
    "omp|$HOME/.omp/agent|omp|skills:$HOME/.omp/agent/skills;skills:$HOME/.omp/profiles/*/agent/skills;prune-dangling:$HOME/.omp/agent/agents;prune-dangling:$HOME/.omp/profiles/*/agent/agents;config:$HOME/.omp/agent::$REPO_ROOT/harness/omp;config:$PI_AGENT_DIR/intercom::$REPO_ROOT/harness/pi/extensions/pi-intercom;omp-plugin-manifest:$REPO_ROOT/harness/omp/plugins/pi-intercom.txt;omp-plugin-manifest:$REPO_ROOT/harness/omp/plugins/pi-jev.txt;omp-status-line:$REPO_ROOT/harness/omp/status-line/apply.sh"
    "codex|$HOME/.codex|codex|skills:$HOME/.codex/skills"
    "orca|$HOME/.config/orca|orca|orca-plugins:$REPO_ROOT/harness/orca/plugins.txt"
  )

  source "$(dirname "${BASH_SOURCE[0]}")/modules/artifacts.sh"
  source "$(dirname "${BASH_SOURCE[0]}")/modules/config.sh"
  source "$(dirname "${BASH_SOURCE[0]}")/modules/pi.sh"
  source "$(dirname "${BASH_SOURCE[0]}")/modules/durable.sh"
  source "$(dirname "${BASH_SOURCE[0]}")/modules/patches.sh"
  source "$(dirname "${BASH_SOURCE[0]}")/modules/omp.sh"
  source "$(dirname "${BASH_SOURCE[0]}")/modules/orca.sh"
  source "$(dirname "${BASH_SOURCE[0]}")/modules/tools.sh"

  # Managed profiles are copied only after the strict candidate patch succeeds.
  DELEGATION_PATCH_READY=0
  DELEGATION_SETTINGS_PATCH_READY=0
  DELEGATION_FOREGROUND_PATCH_READY=0
  DELEGATION_HANDOFF_PATCH_READY=0

  # Present if the home dir exists or any listed binary is on PATH.
  present() {
    [ -d "$1" ] && return 0
    local IFS=','; for b in $2; do command -v "$b" >/dev/null 2>&1 && return 0; done
    return 1
  }

  install_typesafe_secret
  install_pi_jev_auto_modes

  for entry in "${HARNESSES[@]}"; do
    IFS='|' read -r name detect_dir bins typemap <<<"$entry"
    if ! present "$detect_dir" "$bins"; then echo "skip $name (not installed)"; continue; fi
    echo "== $name"
    IFS=';' read -ra pairs <<<"$typemap"
    for pair in "${pairs[@]}"; do
      type="${pair%%:*}"; pattern="${pair#*:}"
      # config pairs encode both destination and source as DEST::SRC and are
      # copied rather than symlinked, so they bypass the shared linker loop.
      if [ "$type" = "config" ]; then
        install_config "${pattern%%::*}" "${pattern##*::}"; continue
      fi
      # The OMP status-line applicator follows its config copy so it can merge its
      # managed schema keys without copying a partial config.yml into the agent dir.
      if [ "$type" = "omp-status-line" ]; then
        install_omp_status_line "$pattern"
        continue
      fi
      # hoist pairs encode NPMDIR::SETTINGS; they bypass the linker loop too.
      if [ "$type" = "hoist" ]; then
        install_pnpm_hoist "${pattern%%::*}" "${pattern##*::}"; continue
      fi
      # vendor-git pairs encode VENDORDIR::MANIFESTDIR (pinned git clones).
      if [ "$type" = "vendor-git" ]; then
        install_vendor_git "${pattern%%::*}" "${pattern##*::}" || PATCH_FAILED=1; continue
      fi
      # patch-* types carry the path of the installed package or file to patch.
      if [ "$type" = "patch-diff-sdk" ]; then
        install_diff_sdk_patch "$pattern" || PATCH_FAILED=1
        continue
      fi
      if [ "$type" = "patch-jev-client" ]; then
        install_jev_client_patch "$pattern" || PATCH_FAILED=1
        continue
      fi
      if [ "$type" = "patch-jev-prompt-guard" ]; then
        install_jev_prompt_guard_patch "$pattern" || PATCH_FAILED=1
        continue
      fi
      if [ "$type" = "patch-jev-conservative-thinking" ]; then
        install_jev_conservative_thinking_patch "$pattern" || PATCH_FAILED=1
        continue
      fi
      if [ "$type" = "patch-jev-self-improve-thinking" ]; then
        install_jev_self_improve_thinking_patch "$pattern" || PATCH_FAILED=1
        continue
      fi
      if [ "$type" = "patch-intercom-wake-idle" ]; then
        install_intercom_wake_description_patch "$pattern" || PATCH_FAILED=1
        continue
      fi
      if [ "$type" = "patch-fallback" ]; then
        install_fallback_quota_patch "$pattern" || PATCH_FAILED=1
        continue
      fi
      if [ "$type" = "remove-retired-delegation" ]; then
        remove_retired_delegation_state "$pattern" || PATCH_FAILED=1
        continue
      fi
      if [ "$type" = "remove-retired-lite-subagents" ]; then
        remove_retired_lite_subagents_state "$pattern" || PATCH_FAILED=1
        continue
      fi
      if [ "$type" = "patch-tintinweb-subagents-strict-dispatch" ]; then
        if install_tintinweb_subagents_strict_dispatch_patch "$pattern"; then
          DELEGATION_PATCH_READY=1
        else
          PATCH_FAILED=1
        fi
        continue
      fi
      if [ "$type" = "patch-tintinweb-subagents-project-settings" ]; then
        if install_tintinweb_subagents_project_settings_patch "$pattern"; then
          DELEGATION_SETTINGS_PATCH_READY=1
        else
          PATCH_FAILED=1
        fi
        continue
      fi
      if [ "$type" = "patch-tintinweb-subagents-foreground-only" ]; then
        if install_tintinweb_subagents_foreground_only_patch "$pattern"; then
          DELEGATION_FOREGROUND_PATCH_READY=1
        else
          PATCH_FAILED=1
        fi
        continue
      fi
      if [ "$type" = "patch-tintinweb-subagents-foreground-handoff" ]; then
        if install_tintinweb_subagents_foreground_handoff_patch "$pattern"; then
          DELEGATION_HANDOFF_PATCH_READY=1
        else
          PATCH_FAILED=1
        fi
        continue
      fi
      if [ "$type" = "pi-agents" ]; then
        if [ "$DELEGATION_PATCH_READY" = 1 ] && [ "$DELEGATION_SETTINGS_PATCH_READY" = 1 ] && [ "$DELEGATION_FOREGROUND_PATCH_READY" = 1 ] && [ "$DELEGATION_HANDOFF_PATCH_READY" = 1 ]; then
          install_pi_agents "$pattern" || PATCH_FAILED=1
        else
          disable_managed_pi_agents "$pattern" || PATCH_FAILED=1
        fi
        continue
      fi
      # OMP plugin manifests are repository metadata, not copied runtime config.
      if [ "$type" = "omp-plugin-manifest" ]; then
        install_omp_plugin_manifest "$pattern"; continue
      fi
      if [ "$type" = "orca-plugins" ]; then
        install_orca_plugin_manifest "$pattern" || PATCH_FAILED=1; continue
      fi
      if [ "$type" = "prune-dangling" ]; then
        prune_dangling_artifacts "$pattern"; continue
      fi
      install_artifacts "$type" "$pattern"
    done
  done

  # Durable is an optional Pi companion. Its vendor-git pair is kept here rather
  # than in Pi's typemap because Node gates both cloning and dependency setup.
  if [ "${DURABLE_SKIP:-0}" = 1 ]; then
    echo "== durable (skipped by DURABLE_SKIP=1)"
  elif [ -d "$PI_AGENT_DIR" ] && command -v node >/dev/null 2>&1 && \
       node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)'; then
    echo "== durable"
    install_durable "${DURABLE_VENDOR_PAIR%%::*}" "${DURABLE_VENDOR_PAIR##*::}" || PATCH_FAILED=1
  else
    echo "== durable (skipped; requires Pi and Node >= 22.19)"
  fi

  # After the harness loop so a fresh install has copied the CLIs first.
  install_pi_cli_links
  install_self_improve_repo

  case "$action" in
    all) bash "$tools_installer" --install-all || tool_status=$? ;;
    one) bash "$tools_installer" --install "$tool" || tool_status=$? ;;
  esac
  check_tools

  # A failed required patch must not look like a successful install, but it should
  # not abort the unrelated installs above either, so fail only at the end.
  if [ "${PATCH_FAILED:-0}" = 1 ]; then
    echo "install.sh: a required patch failed (see [patch-*] above)" >&2
    exit 1
  fi
  return "$tool_status"
}
