# Orca harness

`install.sh` installs [Orca](https://orca.dev/plugins) plugins through Orca's own
`orca plugin` CLI. Orca must be running; otherwise the step is skipped.

| Repository path | Install destination | Purpose |
| --- | --- | --- |
| [`harness/orca/plugins.txt`](plugins.txt) | Not copied; read by the installer | Lists plugins to install, each with the access level you have reviewed. |
| [`harness/orca/README.md`](README.md) | Not copied | This document. |

## Manifest

One plugin per line: `<source> <execution level> [capability ...]`.

- `source` is a catalog id (`stablyai.orca-excalidraw`), `owner/repo[@ref]`, a Git URL, or
  `./path` to a plugin folder in this repository. Folders are re-copied on every run.
- Plugins that run code need approval. The installer approves one only when the
  access Orca offers (execution level and capabilities) equals the manifest line. Any
  other access, such as a plugin update that asks for more, fails with a message and
  waits for you to review it and run the `orca plugin install ... --approve` command.

Installed catalog plugins are left alone on rerun. Set `ORCA_PLUGINS_UPDATE=1` to run
`orca plugin update` for them (each takes about 30 seconds). Removing a line does not
uninstall the plugin; use `orca plugin uninstall`.

## Developing a plugin

Scaffold with `orca plugin create`, iterate with `orca plugin dev watch <dir>`, and check
with `orca plugin check <dir>`. To have `install.sh` manage it, keep the folder in this
repository and add a `./<folder> <execution level>` line.
