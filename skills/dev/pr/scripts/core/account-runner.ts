import { accountFor } from "../../../../../lib/accounts.ts";
import { configPaths, parseSharedConfig } from "../../../../../lib/config.ts";
import { readOrNull } from "../../../../../lib/runtime.ts";
import type { CommandRunner } from "./runner.ts";

function slug(value: string): string | null {
  const match = /^(?:https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/|$)/i.exec(value);
  return match ? `${match[1]}/${match[2]}` : null;
}

/** Bind GitHub calls to the target repository's configured account. */
export function accountRunner(runner: CommandRunner, invocation: string[], env: NodeJS.ProcessEnv = process.env): CommandRunner {
  let origin: Promise<string | null> | undefined;
  const repoIndex = invocation.indexOf("--repo");
  const explicit = (repoIndex >= 0 ? invocation[repoIndex + 1] : undefined) ?? invocation.map(slug).find((value) => value !== null) ?? null;
  return async (command, args, callEnv = env, cwd, timeoutMs) => {
    if (command !== "gh") return runner(command, args, callEnv, cwd, timeoutMs);
    const paths = env.AGENTIC_TOOLS_CONFIG ? [env.AGENTIC_TOOLS_CONFIG] : configPaths(env);
    let accounts: ReturnType<typeof parseSharedConfig>["accounts"] = [];
    for (const path of paths) {
      const text = readOrNull(path);
      if (text !== null) { accounts = parseSharedConfig(text, path).accounts; break; }
      if (env.AGENTIC_TOOLS_CONFIG) throw new Error("configured accounts file is unavailable");
    }
    if (!accounts.length) return runner(command, args, callEnv, cwd, timeoutMs);
    const repoFlag = args.indexOf("--repo");
    const repo = repoFlag >= 0 ? args[repoFlag + 1] : undefined;
    const target = repo ?? explicit ?? await (origin ??= runner("git", ["remote", "get-url", "origin"], callEnv, cwd).then((result) => result.ok ? slug(result.stdout.trim()) : null));
    const account = target ? accountFor(accounts, target) : null;
    if (!account) return runner(command, args, callEnv, cwd, timeoutMs);
    const authEnv: NodeJS.ProcessEnv = { ...callEnv, GH_PROMPT_DISABLED: "1" };
    delete authEnv.GH_TOKEN;
    delete authEnv.GITHUB_TOKEN;
    const tokenResult = await runner("gh", ["auth", "token", "-u", account.login], authEnv, cwd);
    const token = tokenResult.stdout.trim();
    if (!tokenResult.ok || !token) throw new Error(`could not retrieve GitHub token for configured account ${account.login}`);
    const result = await runner(command, args, { ...callEnv, GH_TOKEN: token }, cwd, timeoutMs);
    return { ...result, stdout: result.stdout.replaceAll(token, "[REDACTED]"), stderr: result.stderr.replaceAll(token, "[REDACTED]") };
  };
}
