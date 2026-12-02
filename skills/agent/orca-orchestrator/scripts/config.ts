#!/usr/bin/env node
/**
 * orca-orchestrator configuration, read from the `orchestrator` section of the shared
 * agentic-tools config file. Run directly to print the effective settings as JSON:
 *
 *   node config.ts [--config <path>]
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { configPaths, parseSharedConfig, toolSection } from "../../../../lib/config.ts";
import { readOrNull, type Read } from "../../../../lib/runtime.ts";

export interface Config {
  /** Repos (Orca display name, folder name, or `owner/repo`) the orchestrator never reports on or acts on. */
  ignore: string[];
}

export const defaultConfig = (): Config => ({ ignore: [] });

export function parseConfig(text: string, source: string): Config {
  const shared = parseSharedConfig(text, source);
  const fail = (msg: string): never => { throw new Error(`${source}: orchestrator.${msg}`); };
  const section = toolSection(shared, "orchestrator", source);
  const out = defaultConfig();
  for (const [key, value] of Object.entries(section)) {
    if (key === "$comment") continue;
    if (key === "ignore") {
      if (!Array.isArray(value) || !value.every((x) => typeof x === "string" && x.length > 0)) fail("ignore must be an array of non-empty strings");
      out.ignore = [...(value as string[])];
    } else if (key === "review") {
      // Removed: reviewer sessions post their own reviews. Accepted and ignored so older configs still load.
    } else fail(`unknown key "${key}"`);
  }
  return out;
}

/** The explicit file, else `AGENTIC_TOOLS_CONFIG`, else the first shared config path that exists, else defaults. */
export function loadConfig(explicit: string | undefined, env: NodeJS.ProcessEnv, read: Read = readOrNull): { config: Config; source: string } {
  const chosen = explicit ?? env.AGENTIC_TOOLS_CONFIG;
  if (chosen) {
    const text = read(chosen);
    if (text === null) throw new Error(`config file not found: ${chosen}`);
    return { config: parseConfig(text, chosen), source: chosen };
  }
  for (const path of configPaths(env)) {
    const text = read(path);
    if (text !== null) return { config: parseConfig(text, path), source: path };
  }
  return { config: defaultConfig(), source: "defaults" };
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  try {
    const { values } = parseArgs({ args: process.argv.slice(2), options: { config: { type: "string" } }, strict: true });
    const { config, source } = loadConfig(values.config, process.env);
    process.stdout.write(`${JSON.stringify({ source, ...config }, null, 2)}\n`);
  } catch (e) {
    process.stderr.write(`orca-orchestrator config: ${(e as Error).message}\n`);
    process.exitCode = 2;
  }
}
