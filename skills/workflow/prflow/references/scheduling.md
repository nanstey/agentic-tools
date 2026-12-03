# Scheduling prflow

prflow does not depend on any scheduler or agent. `prflow watch` is the whole
contract; any scheduler that can run a command on an interval and do something
with its stdout can drive it.

## The watch contract

```
node <skill-dir>/scripts/prflow.ts watch [--name <job>] [--config <path>] [scope flags]
```

| Result | stdout | Exit | State |
| --- | --- | --- | --- |
| Actionable set changed | Grouped report of non-`waiting` items | 0 | Saved |
| Unchanged, or nothing actionable | Empty | 0 | Unchanged |
| Scan error (any `warn:`) or bad config | Empty; details on stderr | 1 | Unchanged |

- **Notify on non-empty stdout. Alert on non-zero exit.** Nothing else is needed.
- State lives in `${XDG_STATE_HOME:-~/.local/state}/prflow/watch-<name>.txt`.
  Use a distinct `--name` per scheduled job; two jobs sharing a name would
  suppress each other's reports. `--state <path>` overrides the file.
- A scan error never updates state, so a partial scan cannot hide an item and
  announce it again later. The next successful run reports normally.
- A run holds `<state>.lock` while it scans. An overlapping run of the same job
  exits 0 silently; a lock older than 30 minutes is treated as stale. State is
  written atomically.
- Watch is read-only toward GitHub and Orca. It writes only its state and lock files.

## The tick contract

```
node <skill-dir>/scripts/prflow.ts tick [--state-dir <path>] [--config <path>] [scope flags]
```

`tick` is a superset of `watch`: the same scan and report, plus state, rails,
an event feed, the safe actions (see `references/state.md`), and Pi dispatch
(see `references/dispatch.md`). Actions stay dry runs until the config sets
`prflow.actions.dryRun` to `false`, and dispatch until it sets
`prflow.dispatch.dryRun` to `false`.

| Result | stdout | Exit |
| --- | --- | --- |
| New events, or the report changed | `## New events (n)` lines, then the grouped report | 0 |
| Nothing new | Empty | 0 |
| Backing off after a failure, or another tick running | Empty | 0 |
| Scan error, poll budget exceeded, or bad config | Empty; details on stderr | 1 |

Notify on non-empty stdout and alert on non-zero exit, as with `watch`. A
`watch` job keeps working unchanged; switch a job from `watch` to `tick` when
you want the state and feed.

## Set up a schedule (agent steps)

1. **Config.** Run `prflow config`. If it shows the wrong accounts, copy the
   repository's `config.example.json` to `<repo-root>/config.json` (git-ignored)
   or `${XDG_CONFIG_HOME:-~/.config}/agentic-tools/config.json` and edit it.
   Ask the user which accounts cover which owners or repos; do not guess.
2. **Auth.** Every configured login must pass `gh auth token -u <login>` in
   the scheduler's environment, not just the user's shell. On Linux, `gh`
   keyring storage needs the user session bus (`DBUS_SESSION_BUS_ADDRESS`);
   plain cron usually lacks it, while systemd user timers have it.
3. **Paths.** Schedulers run with a minimal `PATH`. Use absolute paths for
   `node` (`command -v node`) and the skill directory, and put the
   directories of `gh`, `git`, and `orca-ide` on `PATH` in the job. Without
   `orca-ide`, pass `--no-worktrees` or every run fails with a scan error.
   prflow runs `$ORCA_CLI_COMMAND` when Orca set it, else `orca-ide`, never
   bare `orca`, which is the GNOME screen reader on some Linux desktops.
4. **HOME.** prflow reads config, state, and `gh` auth from the real home
   directory. If the scheduler changes `HOME`, set it back in the job or pass
   `--config` and `--state` explicitly.
5. **Dry run.** Run the exact job command twice by hand with a throwaway
   `--state`: the first run prints the report (or nothing), the second prints
   nothing and exits 0.
6. **Create the job** with the scheduler's own tooling, delivering stdout to
   the user and failures to wherever the user wants alerts. Pick an interval
   of 10 to 30 minutes unless the user says otherwise; each run makes three
   GitHub searches per account scope, one at a time, plus one call per PR.
   Searches run `prflow.rails.searchGapSeconds` apart. A rate-limited search
   retries after `Retry-After` or `searchRetrySeconds`; if it stays limited,
   it and the run's remaining searches use their last good results and the
   tick continues (`scan-partial` events). With no last good results the tick
   fails without backoff, and the next scheduled run tries again.
7. **Verify** with the scheduler's run history after the first scheduled run.

Never schedule anything that merges, approves, or comments. Turn off either
dry run for `tick` only when the user asks. A Pi dispatch can take longer than
one tick: the next tick watches it through its lease, so a 15-minute schedule
needs no change.

## Examples

Replace `<node>`, `<skill-dir>`, and `<path>` with the absolute values from
step 3.

### cron

```
MAILTO=you@example.com
PATH=<path>
*/15 * * * * <node> <skill-dir>/scripts/prflow.ts watch --name cron
```

cron mails any stdout or stderr and sends nothing for a silent run, so reports
and errors both arrive and quiet runs stay quiet. Requires a working local MTA.

### systemd user timer

`~/.config/systemd/user/prflow-watch.service`:

```
[Service]
Type=oneshot
Environment=PATH=<path>
ExecStart=<node> <skill-dir>/scripts/prflow.ts watch --name systemd
```

`~/.config/systemd/user/prflow-watch.timer`:

```
[Timer]
OnCalendar=*:0/15
Persistent=true

[Install]
WantedBy=timers.target
```

Enable with `systemctl --user enable --now prflow-watch.timer`. Output goes to
the journal; add an `ExecStartPost` or an `OnFailure=` unit to notify.

### Hermes

Hermes runs only scripts that resolve inside `~/.hermes/scripts/` (symlinks out
of it are blocked) and may point `HOME` at its profile directory, recording the
real one in `HERMES_REAL_HOME`. Write a shim there:

```bash
#!/usr/bin/env bash
# ~/.hermes/scripts/prflow-watch.sh
set -euo pipefail
export HOME="${HERMES_REAL_HOME:-$HOME}"
export PATH="<path>:$PATH"
exec <node> <skill-dir>/scripts/prflow.ts watch --name hermes
```

Then create a no-agent job, which delivers stdout verbatim and stays silent on
empty output:

```
hermes cron create --name prflow-watch --script prflow-watch.sh --no-agent --deliver <target> "every 15m"
```

Check it with `hermes cron run <id>`, `hermes cron tick`, and
`hermes cron runs <id>`.

### Orca automation precheck

An Orca automation runs its `--precheck` command before each scheduled run and
starts the agent only when it exits 0; any other exit, error, or timeout
records `skipped_precheck`. Orca spawns the command from the app with
`shell: true`, the app's environment, and the automation's folder as `cwd`. The
default time limit is 60 seconds (`--precheck-timeout`, at most 600).

A precheck has no Orca identity (neither `ORCA_TERMINAL_HANDLE` nor
`ORCA_AGENT_SESSION_ID` is set), so `orca-ide orchestration send` has no sender
and fails with `no_active_sender_terminal`. Read calls work and
`orca-ide agent launch` needs no sender. A tick without a sender never mails:
it launches a fresh Pi beside an idle session, never interrupts a busy one, and
skips nudges (see [Orca sender](dispatch.md#orca-sender)). So:

- Run `prflow watch` (read-only) in the precheck, never `prflow tick`. A
  precheck has side effects only through the agent run it starts.
- Run `prflow tick` in the automation's agent run. That run is an Orca chat
  (`sessionKind: chat`), like a bot's own chat: it has `ORCA_AGENT_SESSION_ID`
  but no terminal handle. Orca identifies the chat as the sender from its
  environment when prflow runs Orca's own CLI (`$ORCA_CLI_COMMAND`, which Orca
  sets in the run); prflow passes no `--from`.
- Watch prints nothing when nothing changed, but a precheck must exit non-zero
  to skip. Wrap it so empty stdout exits 1 and a failure becomes output.

The `orca-orchestrator` skill's `scripts/tick.ts` is that wrapper: it runs
`repo-sync run`, `prflow watch --name orca-orchestrator`, and
`prflow status --sessions` (to catch dispatches past their lease and waiting
briefs the next tick would deliver, which only a tick moves), writes the
combined feed to a file, and exits 0 only when the feed is non-empty. Its
`SKILL.md` is the runbook for the agent run, including the `automations create`
command. Give it `--precheck-timeout 240`.

Run now and `orca-ide automations run` bypass the precheck; the runbook covers
that case.

### Other agent schedulers

Any scheduler that can run a command works the same way: run `prflow watch`
with a unique `--name`, forward non-empty stdout, alert on exit 1. If the
scheduler can only start an agent, give the agent the same command and tell it
to relay stdout verbatim and say nothing when stdout is empty.
