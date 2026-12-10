import { targetRoot } from "./resolve.ts";
import type { CommandRunner } from "./runner.ts";

export type PrTemplate = { status: "found"; selected: { path: string; content: string }; alternatives: string[] } | { status: "none" } | { status: "unavailable"; reason: "root" | "missing-head" | "tree" | "symlink" | "oversize" | "invalid" | "unreadable"; path?: string };
const files = [".github/pull_request_template.md", ".github/PULL_REQUEST_TEMPLATE.md", "docs/pull_request_template.md", "docs/PULL_REQUEST_TEMPLATE.md", "pull_request_template.md", "PULL_REQUEST_TEMPLATE.md"];
const directories = [".github/PULL_REQUEST_TEMPLATE/", "docs/PULL_REQUEST_TEMPLATE/", "PULL_REQUEST_TEMPLATE/"];
const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
export function orderTemplates(paths: string[]): string[] {
  const unique = new Set(paths);
  return [...files.filter((path) => unique.has(path)), ...directories.flatMap((dir) => [...unique].filter((path) => path.startsWith(dir) && !path.slice(dir.length).includes("/") && path.endsWith(".md")).sort(byteOrder))];
}
export async function detectTemplate(head: string, runner: CommandRunner): Promise<PrTemplate> {
  let root: string;
  try { root = await targetRoot(runner); } catch { return { status: "unavailable", reason: "root" }; }
  const tree = await runner("git", ["ls-tree", "-r", "-z", head, "--", ".github", "docs", "pull_request_template.md", "PULL_REQUEST_TEMPLATE.md", "PULL_REQUEST_TEMPLATE"], process.env, root);
  if (!tree.ok) return { status: "unavailable", reason: /not a tree object|not a valid object name|bad object/i.test(tree.stderr) ? "missing-head" : "tree" };
  const blobs = new Map<string, { oid: string; mode: string }>();
  for (const entry of tree.stdout.split("\0")) {
    const match = entry.match(/^([0-7]{6}) blob ([a-f\d]{40,64})\t([\s\S]+)$/);
    if (match) blobs.set(match[3]!, { oid: match[2]!, mode: match[1]! });
  }
  const candidates = orderTemplates([...blobs.keys()]);
  if (!candidates.length) return { status: "none" };
  const path = candidates[0]!;
  const blob = blobs.get(path)!;
  if (blob.mode === "120000") return { status: "unavailable", reason: "symlink", path };
  const size = await runner("git", ["cat-file", "-s", blob.oid], process.env, root);
  if (!size.ok) return { status: "unavailable", reason: "unreadable", path };
  if (!/^\d+$/.test(size.stdout.trim()) || !Number.isSafeInteger(Number(size.stdout.trim()))) return { status: "unavailable", reason: "invalid", path };
  if (Number(size.stdout.trim()) > 65536) return { status: "unavailable", reason: "oversize", path };
  const content = await runner("git", ["cat-file", "blob", blob.oid], process.env, root);
  if (!content.ok) return { status: "unavailable", reason: "unreadable", path };
  if (Buffer.byteLength(content.stdout) !== Number(size.stdout.trim()) || content.stdout.includes("\0")) return { status: "unavailable", reason: "invalid", path };
  return { status: "found", selected: { path, content: content.stdout }, alternatives: candidates.slice(1) };
}

export function templateHeadings(text: string): string[] {
  let comment = false; let fence: { char: string; length: number } | undefined;
  const headings: string[] = [];
  for (const original of text.split(/\r?\n/)) {
    let line = original;
    if (!comment) {
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (marker) {
        const token = marker[1]!;
        if (!fence) fence = { char: token[0]!, length: token.length };
        else if (token[0] === fence.char && token.length >= fence.length && line.slice(marker[0].length).trim() === "") fence = undefined;
        continue;
      }
      if (fence) continue;
    }
    let visible = "";
    while (line) {
      if (comment) { const end = line.indexOf("-->"); if (end < 0) break; comment = false; line = line.slice(end + 3); }
      else { const start = line.indexOf("<!--"); if (start < 0) { visible += line; break; } visible += line.slice(0, start); line = line.slice(start + 4); comment = true; }
    }
    const heading = visible.match(/^ {0,3}#{1,6}[ \t]+(.*)$/);
    if (heading) headings.push(heading[1]!.replace(/[ \t]+#+[ \t]*$/, "").trim().toLowerCase());
  }
  return headings;
}
