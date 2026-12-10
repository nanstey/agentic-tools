import test from "node:test";
import assert from "node:assert/strict";
import { detectTemplate, orderTemplates, templateHeadings } from "../scripts/core/template.ts";
import { isPlaceholderDescription } from "../scripts/core/facts.ts";
import type { CommandRunner } from "../scripts/core/runner.ts";

const oid = "a".repeat(40);
const paths = [".github/pull_request_template.md", ".github/PULL_REQUEST_TEMPLATE.md", "docs/pull_request_template.md", "docs/PULL_REQUEST_TEMPLATE.md", "pull_request_template.md", "PULL_REQUEST_TEMPLATE.md", ".github/PULL_REQUEST_TEMPLATE/A.md", ".github/PULL_REQUEST_TEMPLATE/z.md", "docs/PULL_REQUEST_TEMPLATE/a.md", "PULL_REQUEST_TEMPLATE/b.md"];
function runner(paths: string[], content = "## Context\n", failure = ""): CommandRunner {
  return async (_command, args) => {
    if (args[0] === failure) return { ok: false, stdout: "", stderr: "failed" };
    if (args[0] === "rev-parse") return { ok: true, stdout: "/repo", stderr: "" };
    if (args[0] === "ls-tree") return { ok: true, stdout: paths.map((path) => `100644 blob ${oid}\t${path}\0`).join(""), stderr: "" };
    if (args[0] === "cat-file") return { ok: true, stdout: args[1] === "-s" ? String(Buffer.byteLength(content)) : content, stderr: "" };
    throw new Error(args.join(" "));
  };
}
test("template candidates use fixed precedence regardless of tree order", async () => {
  assert.deepEqual(orderTemplates([...paths].reverse()), paths);
  for (let i = 0; i < paths.length; i++) {
    const result = await detectTemplate(oid, runner(paths.slice(i).reverse()));
    assert.deepEqual(result, { status: "found", selected: { path: paths[i], content: "## Context\n" }, alternatives: paths.slice(i + 1) });
  }
  assert.deepEqual(orderTemplates(["docs/PULL_REQUEST_TEMPLATE/nested/x.md", "docs/PULL_REQUEST_TEMPLATE/a.txt"]), []);
});
test("template absence and failures are distinct and fail closed", async () => {
  assert.deepEqual(await detectTemplate(oid, runner([])), { status: "none" });
  for (const [failure, reason] of [["rev-parse", "root"], ["ls-tree", "tree"], ["cat-file", "unreadable"]]) { const result = await detectTemplate(oid, runner(paths, "text", failure)); assert.equal(result.status, "unavailable"); if (result.status === "unavailable") assert.equal(result.reason, reason); }
  assert.deepEqual(await detectTemplate(oid, runner(paths, "x".repeat(65537))), { status: "unavailable", reason: "oversize", path: paths[0] });
});
test("template headings ignore comments and fenced code in template and body", () => {
  const template = "<!--\n## Hidden\n-->\n```md\n## Example\n```\n## Context\n### Validation\n";
  assert.deepEqual(templateHeadings(template), ["context", "validation"]);
  assert.equal(isPlaceholderDescription("Feature", template, template), true);
  assert.equal(isPlaceholderDescription("Feature", "## CONTEXT\nDone\n### Validation\nPassed", template), false);
  assert.equal(isPlaceholderDescription("Feature", "## Context\nDone\n<!-- ### Validation -->", template), true);
  assert.equal(isPlaceholderDescription("Feature", "## Context\nDone\n```\n### Validation\n```", template), true);
  assert.equal(isPlaceholderDescription("Feature", "", template), true);
  assert.equal(isPlaceholderDescription("Feature", "different", "no headings"), false);
  assert.equal(isPlaceholderDescription("Feature", "different", null), false);
  assert.equal(isPlaceholderDescription("Feature", "", null), true);
});

test("symlink templates are not read as link text", async () => {
  const base = runner(paths);
  const result = await detectTemplate(oid, async (command, args, env, cwd) => {
    if (args[0] === "ls-tree") return { ok: true, stdout: `120000 blob ${oid}\t${paths[0]}\0`, stderr: "" };
    if (args[0] === "cat-file") throw new Error("must not read symlink");
    return base(command, args, env, cwd);
  });
  assert.deepEqual(result, { status: "unavailable", reason: "symlink", path: paths[0] });
});
