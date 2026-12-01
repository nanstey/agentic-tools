export type Action = "lifecycle" | "info" | "create" | "push" | "description" | "screenshots" | "rebase" | "restack" | "split" | "stack" | "ci" | "review" | "comments" | "verification" | "ready" | "merge" | "automerge";
export type Mode = "none" | "fix" | "comment" | "report" | "force";
export type PrOwner = "own" | "other" | "fork";
type Permissions = Record<PrOwner, readonly string[]>;
type ModePermissions = Partial<Record<Mode, Permissions>>;
const none: Permissions = { own: [], other: [], fork: [] };
const perms = (own: string[] = [], other: string[] = [], fork: string[] = []): Permissions => ({ own, other, fork });
const modes = (base: Permissions, fix?: Permissions, comment?: Permissions, report?: Permissions, force?: Permissions): ModePermissions => ({ none: base, ...(fix !== undefined ? { fix } : {}), ...(comment !== undefined ? { comment } : {}), ...(report !== undefined ? { report } : {}), ...(force !== undefined ? { force } : {}) });
const lifecycleOwn = ["create-pr", "convert-draft", "convert-ready", "rerun-check", "rerequest", "attach", "edit-body", "push", "resolve-threads", "post-comment", "react"];
const reviewPublication = perms([], ["post-review", "react"], ["post-review", "react"]);
export const AUTHORIZATION_TABLE: Record<Action, ModePermissions> = {
  lifecycle: modes(perms(lifecycleOwn, ["react"], ["react"]), undefined, undefined, undefined, perms(lifecycleOwn, ["react"], ["react"])),
  info: modes(none),
  create: modes(perms(["create-pr", "edit-body"])),
  push: modes(perms(["push", "edit-body", "convert-draft"])),
  description: modes(perms(["edit-body", "convert-draft"])),
  screenshots: modes(perms(["edit-body", "attach", "convert-draft"])),
  rebase: modes(perms(["push", "edit-body", "convert-draft"])),
  restack: modes(perms(["push", "edit-body", "convert-draft"])),
  split: modes(perms(["push", "edit-body", "create-pr", "convert-draft"])),
  stack: modes(perms(["push", "edit-body", "create-pr", "stack-link", "convert-draft"])),
  ci: modes(perms(["push", "edit-body", "rerun-check", "convert-draft"]), perms(["push", "edit-body", "rerun-check", "convert-draft"])),
  review: modes(reviewPublication, perms(["push", "edit-body", "convert-draft"]), reviewPublication, none),
  comments: modes(perms(["push", "post-comment", "resolve-threads", "rerequest", "edit-body", "convert-draft"]), perms(["push", "post-comment", "resolve-threads", "rerequest", "edit-body", "convert-draft"])),
  verification: modes(none, perms(["edit-body", "push", "convert-draft"]), perms([], ["post-comment"], ["post-comment"]), none),
  ready: modes(perms(["convert-ready"]), undefined, undefined, undefined, perms(["convert-ready"])),
  merge: modes(perms(["merge"]), undefined, undefined, undefined, perms(["merge"])),
  automerge: modes(perms([...lifecycleOwn, "merge"]), undefined, undefined, undefined, perms([...lifecycleOwn, "merge"])),
};
export function authorize(action: Action, mode: Mode, owner: PrOwner, draftedForChanges = false): string[] {
  const permissions = AUTHORIZATION_TABLE[action]?.[mode];
  if (!permissions) throw new Error(`blocked: authorization mode — ${action}/${mode} is unsupported; unblock requires: a supported action and mode`);
  const allowed = [...permissions[owner]];
  if (draftedForChanges && owner === "own" && !["lifecycle", "automerge", "ready", "merge"].includes(action)) allowed.push("convert-ready (restore)");
  return allowed;
}
export function renderAuthorizationTable(): string {
  const rows = ["| Action | Mode | Own | Other | Fork |", "| --- | --- | --- | --- | --- |"];
  for (const [action, byMode] of Object.entries(AUTHORIZATION_TABLE)) for (const [mode, owners] of Object.entries(byMode)) rows.push(`| ${action} | ${mode} | ${owners.own.join(", ") || "—"} | ${owners.other.join(", ") || "—"} | ${owners.fork.join(", ") || "—"} |`);
  return rows.join("\n");
}
