import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountRunner } from "../scripts/core/account-runner.ts";
import type { CommandRunner } from "../scripts/core/runner.ts";

test("mapped account supplies a redacted token without changing ambient auth", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-account-"));
  try {
    const config = join(dir, "config.json");
    writeFileSync(config, JSON.stringify({ accounts: [{ login: "mapped", repos: ["owner/repo"] }] }));
    const calls: { args: string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
    const fake: CommandRunner = async (command, args, env) => {
      calls.push({ args, env });
      if (command === "git") return { ok: true, stdout: "git@github.com:owner/repo.git", stderr: "" };
      if (args[0] === "auth") return { ok: true, stdout: "secret-value\n", stderr: "" };
      return { ok: false, stdout: "secret-value", stderr: "error secret-value" };
    };
    const ambient = { AGENTIC_TOOLS_CONFIG: config, GH_TOKEN: "ambient", GITHUB_TOKEN: "other" };
    const result = await accountRunner(fake, [], ambient)("gh", ["pr", "view"], ambient);
    assert.deepEqual(calls[1]!.args, ["auth", "token", "-h", "github.com", "-u", "mapped"]);
    assert.equal(calls[1]!.env!.GH_TOKEN, undefined);
    assert.equal(calls[2]!.env!.GH_TOKEN, "secret-value");
    assert.equal(result.stdout, "[REDACTED]");
    assert.equal(result.stderr, "error [REDACTED]");
    assert.equal(ambient.GH_TOKEN, "ambient");
    await assert.rejects(accountRunner(fake, [], ambient)("gh", ["api", "repos/other/repo/pulls/1"], ambient), /different configured GitHub account/);
    await assert.rejects(accountRunner(fake, [], { ...ambient, GH_HOST: "enterprise.example" })("gh", ["pr", "view"], { ...ambient, GH_HOST: "enterprise.example" }), /requires github.com/);
    calls.length = 0;
    await accountRunner(fake, ["https://github.com/other/repo/pull/1"], ambient)("gh", ["pr", "view"], ambient);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.env, ambient);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
