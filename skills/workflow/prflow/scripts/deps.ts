import { defaultStateDir, orcaCli, run as runProcess, withoutTokens } from "../../../../lib/runtime.ts";
import { blockedStatePath, clearBlocked, readBlocked } from "../../../../lib/blocked.ts";
import type { CmdResult } from "../../../../lib/runtime.ts";
import { assertReadOnly } from "./adapters/gh.ts";
import { assertDeleteBranch, assertReviewFetch, assertReviewReset, deleteBranchArgs, reviewFetchArgs, reviewResetArgs } from "./adapters/git.ts";
import { agentListArgs, archiveArgs, assertArchive, assertOrca, assertTaskStatusSet, assertWorktreeName, assertWorktreeSet, assertWorktreeStatusSet, assertWorktreeUnparent, closeArgs, detachedEnv, interruptArgs, launchArgs, orcaSender, reviewWorktreeArgs, sendArgs, taskStatusSetArgs, terminalListArgs, waitIdleArgs, worktreeListArgs, worktreeNameArgs,
  assertWorktreeLinkPr, worktreeLinkPrArgs, worktreeSetArgs, worktreeUnparentArgs, worktreeStatusArgs, isReviewBranch } from "./adapters/orca.ts";
import type { TickDeps } from "./tick.ts";
import { jevFromEnv } from "../../../../lib/system-one.ts";

/** Default limit for one child process; `setChildTimeout` overrides it from config. */
let childTimeoutMs = 60_000;

/** Run a child process. It is killed after the child timeout and reported as a failure. */
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<CmdResult> {
  return runProcess(cmd, args, env, cwd, childTimeoutMs);
}

export interface RealDeps extends TickDeps {
  /** Login of the active gh account (ambient auth). */
  whoami(): Promise<string>;
  /** Limit every later child process to `ms`. */
  setChildTimeout(ms: number): void;
}

/** Per-account gh environments and the active login. Never `gh auth switch`. */
function ghAccess() {
  const ambient: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: "1" };
  const envs = new Map<string, Promise<NodeJS.ProcessEnv | string>>();
  let me: Promise<string> | undefined;

  const ambientGh = (args: string[]) => {
    assertReadOnly(args);
    return run("gh", args, ambient);
  };
  const whoami = () =>
    (me ??= ambientGh(["api", "graphql", "-f", "query=query{viewer{login}}"]).then((r) => {
      let login: string | undefined;
      try {
        if (r.ok) login = (JSON.parse(r.stdout) as { data?: { viewer?: { login?: string } } }).data?.viewer?.login;
      } catch {
        // Fall through to the error below.
      }
      if (!login) throw new Error(`cannot resolve the active gh account; pass --user or add a config: ${r.stderr.trim()}`);
      return login;
    }));
  /** Env for `login`, or an error message. */
  const envFor = (login: string) => {
    let p = envs.get(login);
    if (!p) {
      const args = ["auth", "token", "-u", login];
      assertReadOnly(args);
      p = run("gh", args, withoutTokens()).then(async (tok) => {
        if (tok.ok && tok.stdout.trim())
          return { ...withoutTokens(), GH_TOKEN: tok.stdout.trim(), GH_PROMPT_DISABLED: "1" };
        const active = await whoami().catch(() => "");
        if (active.toLowerCase() === login.toLowerCase()) return ambient;
        return `no gh token for ${login} (run gh auth login): ${tok.stderr.trim()}`;
      });
      envs.set(login, p);
    }
    return p;
  };
  /** A read-only gh call as `login`. */
  const gh = async (login: string, args: string[]): Promise<CmdResult> => {
    assertReadOnly(args);
    const env = await envFor(login);
    return typeof env === "string" ? { ok: false, stdout: "", stderr: env } : run("gh", args, env);
  };
  return { whoami, envFor, gh };
}

/**
 * Real dependencies. Each account's gh calls run with `GH_TOKEN` from
 * `gh auth token -u <login>` (never `gh auth switch`). If that lookup fails for
 * the active account (for example auth comes only from `GH_TOKEN`), its calls use
 * ambient auth. Every gh call passes the read-only allowlist first.
 */
export function realDeps(): RealDeps {
  const { whoami, envFor, gh } = ghAccess();

  /**
   * Every Orca call passes the Orca allowlist first. The binary is
   * `$ORCA_CLI_COMMAND` when Orca set it, else `orca-ide` (`orcaCli`): only
   * Orca's own shim lets it identify a chat caller.
   */
  const orcaBin = orcaCli(process.env);
  const orca = (args: string[]) => {
    assertOrca(args);
    return run(orcaBin, args, process.env);
  };
  /** Who Orca mail comes from: this terminal, this chat (bot chats and their automation runs), or nobody. */
  const sender = orcaSender(process.env);

  return {
    whoami,
    now: () => Date.now(),
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    setChildTimeout(ms) {
      childTimeoutMs = ms;
    },
    gh,
    judge: jevFromEnv(process.env),
    prStateDir: defaultStateDir("agentic-tools/pr"),
    async orcaWorktrees() {
      const r = await orca(worktreeListArgs());
      if (!r.ok) throw new Error(r.stderr.trim());
      return r.stdout;
    },
    orcaAgents: () => orca(agentListArgs()),
    orcaTerminals: (worktreeId) => orca(terminalListArgs(worktreeId)),
    launchPi: (worktreeId, prompt) => orca(launchArgs(worktreeId, prompt)),
    canMail: sender.kind !== "none",
    async sendToAgent(handle, subject, body) {
      if (sender.kind === "none") return { ok: false, stdout: "", stderr: "no Orca sender: this run is in neither an Orca terminal (ORCA_TERMINAL_HANDLE) nor an Orca chat (ORCA_AGENT_SESSION_ID)" };
      return orca(sendArgs(handle, subject, body));
    },
    closeTerminal: (handle) => orca(closeArgs(handle)),
    interruptTerminal: (handle) => orca(interruptArgs(handle)),
    waitIdle: (handle) => orca(waitIdleArgs(handle)),
    // Without the caller's Orca identity: a create from a bot chat otherwise lands under the bot's folder despite --no-parent.
    createReviewWorktree(repoId, slug, pr) { const args = reviewWorktreeArgs(repoId, slug, pr); assertOrca(args); return run(orcaBin, args, detachedEnv(process.env)); },
    async unparentReviewWorktree(path, branch) { if (!isReviewBranch(branch)) throw new Error("prflow: review unparent requires a prflow-review branch"); const args = worktreeUnparentArgs(path); assertWorktreeUnparent(args, path); return orca(args); },
    async reviewFetch(path, number, branch) { if (!isReviewBranch(branch)) throw new Error("prflow: review fetch requires a prflow-review branch"); const args = reviewFetchArgs(path, number); assertReviewFetch(args); return run("git", args, process.env); },
    async reviewReset(path, sha, branch) { if (!isReviewBranch(branch)) throw new Error("prflow: review reset requires a prflow-review branch"); const args = reviewResetArgs(path, sha); assertReviewReset(args); return run("git", args, process.env); },
    async reviewHead(path) { const r = await run("git", ["-C", path, "rev-parse", "HEAD"], process.env); return r.ok ? r.stdout.trim() : null; },
    async setReviewWorktree(path, branch, status, comment, unread) { if (!isReviewBranch(branch)) throw new Error("prflow: review status requires a prflow-review branch"); const args = worktreeSetArgs(path, status, comment, unread); assertWorktreeSet(args, path); return orca(args); },
    async nameReviewWorktree(path, branch, name) { if (!isReviewBranch(branch)) throw new Error("prflow: review rename requires a prflow-review branch"); const args = worktreeNameArgs(path, name); assertWorktreeName(args, path); return orca(args); },
    async linkReviewWorktree(path, branch, pr) { if (!isReviewBranch(branch)) throw new Error("prflow: review PR link requires a prflow-review branch"); const args = worktreeLinkPrArgs(path, pr); assertWorktreeLinkPr(args, path, pr); return orca(args); },
    async worktreeHead(path) { const r = await run("git", ["-C", path, "rev-parse", "HEAD"], process.env); return r.ok ? r.stdout.trim() : null; },
    async setTaskStatus(worktreeId, branch, status, comment) { const args = taskStatusSetArgs(worktreeId, status, comment); assertTaskStatusSet(args, branch); return orca(args); },
    async setWorktreeStatus(worktreeId, branch, status) { const args = worktreeStatusArgs(worktreeId, status); assertWorktreeStatusSet(args, branch); return orca(args); },
    readBlocked: () => readBlocked(blockedStatePath()),
    clearBlocked: (worktreeId, setAt) => clearBlocked(blockedStatePath(), worktreeId, setAt),
    async gitDirty(path) {
      const r = await run("git", ["status", "--porcelain"], process.env, path);
      return r.ok ? r.stdout.split("\n").filter(Boolean).length : null;
    },
    async gitUnpushed(path, prHeadSha) {
      const head = await run("git", ["rev-parse", "HEAD"], process.env, path);
      if (!head.ok) return null;
      const sha = head.stdout.trim();
      if (prHeadSha && sha === prHeadSha) return 0;
      // HEAD is part of what the PR pushed (the PR head may be gone after a squash merge).
      if (prHeadSha && (await run("git", ["merge-base", "--is-ancestor", "HEAD", prHeadSha], process.env, path)).ok) return 0;
      const r = await run("git", ["rev-list", "--count", "HEAD", "--not", "--remotes"], process.env, path);
      const n = Number(r.stdout.trim());
      return r.ok && Number.isInteger(n) ? n : null;
    },
    async archiveWorktree(path) {
      const args = archiveArgs(path);
      assertArchive(args);
      return orca(args);
    },
    async branchInfo(path) {
      const dir = await run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], process.env, path);
      const head = await run("git", ["rev-parse", "HEAD"], process.env, path);
      if (!dir.ok || !head.ok) return null;
      const ref = await run("git", ["symbolic-ref", "-q", "--short", "HEAD"], process.env, path);
      return { gitDir: dir.stdout.trim(), branch: ref.ok ? ref.stdout.trim() || null : null, sha: head.stdout.trim() };
    },
    async deleteBranch(gitDir, branch, sha) {
      const args = deleteBranchArgs(gitDir, branch, sha);
      assertDeleteBranch(args);
      const wt = await run("git", ["--git-dir", gitDir, "worktree", "list", "--porcelain"], process.env);
      if (!wt.ok) return wt;
      if (wt.stdout.split("\n").includes(`branch refs/heads/${branch}`))
        return { ok: false, stdout: "", stderr: `${branch} is still checked out in a worktree` };
      return run("git", args, process.env);
    },
  };
}
