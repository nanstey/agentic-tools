import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CmdResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode?: number;
}

/** Run one child process with the caller's timeout (0: none) and kill signal. */
export function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, cwd: string | undefined, timeoutMs: number, killSignal: NodeJS.Signals = "SIGKILL"): Promise<CmdResult> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { env, cwd, maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, killSignal }, (err, stdout, stderr) => {
      const killed = err && (err as { killed?: boolean }).killed;
      const msg = killed ? `${cmd} ${args.slice(0, 2).join(" ")} timed out after ${timeoutMs / 1000}s` : err && !stderr ? err.message : String(stderr);
      const code = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : undefined;
      resolve({ ok: !err, stdout: String(stdout), stderr: msg, ...(code === undefined ? {} : { exitCode: code }) });
    });
    child.stdin?.end();
  });
}

/**
 * The Orca CLI to run. Inside Orca (terminals, chats, bot chats) Orca sets
 * `ORCA_CLI_COMMAND` to a shim that runs the running app's own launcher; only
 * that binary lets Orca identify a chat caller. Elsewhere `orca-ide` from
 * `PATH`, never bare `orca` (the GNOME screen reader on some desktops).
 * Orca sets an absolute path; any other value (relative, or with a newline or
 * NUL) is ignored, so a stray or injected value cannot pick a binary from
 * `PATH` or the working directory.
 */
export function orcaCli(env: NodeJS.ProcessEnv = process.env): string {
  const cli = env.ORCA_CLI_COMMAND?.trim() ?? "";
  return cli.startsWith("/") && !/[\n\0]/.test(cli) ? cli : "orca-ide";
}

export function withoutTokens(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return env;
}

export type Read = (path: string) => string | null;
export const readOrNull: Read = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
};

export function defaultStateDir(name: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(env.XDG_STATE_HOME || join(home, ".local", "state"), name);
}

export function defaultConfigDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.XDG_CONFIG_HOME || join(home, ".config");
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
