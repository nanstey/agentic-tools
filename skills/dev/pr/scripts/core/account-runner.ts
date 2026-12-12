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
  let selected: string | null | undefined;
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
    const apiRepo = args[0] === "api" ? /^repos\/([^/]+\/[^/]+)/.exec(args[1] ?? "")?.[1] : undefined;
    const target = explicit ?? await (origin ??= runner("git", ["remote", "get-url", "origin"], callEnv, cwd).then((result) => result.ok ? slug(result.stdout.trim()) : null));
    const account = target ? accountFor(accounts, target) : null;
    if (selected === undefined) selected = account?.login ?? null;
    const checkTarget = (repo: string | undefined) => {
      if (!repo) return;
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || (accountFor(accounts, repo)?.login ?? null) !== selected)
        throw new Error("repository target uses a different configured GitHub account");
    };
    checkTarget(repoFlag >= 0 ? args[repoFlag + 1] : apiRepo);
    let token = "";
    if (account) {
      if (callEnv.GH_HOST && callEnv.GH_HOST !== "github.com") throw new Error("configured GitHub account requires github.com");
      if (invocation.some((arg) => /^https?:\/\//i.test(arg) && !/^https?:\/\/github\.com\//i.test(arg))) throw new Error("configured GitHub account requires github.com");
      const authEnv: NodeJS.ProcessEnv = { ...callEnv, GH_PROMPT_DISABLED: "1" };
      delete authEnv.GH_TOKEN;
      delete authEnv.GITHUB_TOKEN;
      const tokenResult = await runner("gh", ["auth", "token", "-h", "github.com", "-u", account.login], authEnv, cwd);
      token = tokenResult.stdout.trim();
      if (!tokenResult.ok || !token) throw new Error(`could not retrieve GitHub token for configured account ${account.login}`);
    }
    const result = await runner(command, args, token ? { ...callEnv, GH_TOKEN: token } : callEnv, cwd, timeoutMs);
    if (result.ok && args[0] === "pr" && args[1] === "view" && args.includes("number,url")) {
      try { const data = JSON.parse(result.stdout) as { url?: string }; checkTarget(data.url ? slug(data.url) ?? "invalid" : undefined); }
      catch (error) { if (error instanceof SyntaxError) throw new Error("invalid GitHub PR response"); throw error; }
    }
    return token ? { ...result, stdout: result.stdout.replaceAll(token, "[REDACTED]"), stderr: result.stderr.replaceAll(token, "[REDACTED]") } : result;
  };
}
