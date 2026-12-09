/**
 * Which plugins a project's committed settings turn on, and which marketplaces they name.
 *
 * Two files, both the project's own and both committed:
 * - `.claude/settings.json`, which Claude Code reads, and Copilot CLI reads too;
 * - `.github/copilot/settings.json`, which Copilot CLI and its cloud agent read.
 *
 * Never `settings.local.json`, which is not committed, and never anybody's user settings, which
 * differ from one developer to the next: the lock is the project's, the same rule as for user-level
 * MCP configs.
 *
 * Copilot reads both files and merges them, so they are read as one: a plugin enabled in either is
 * one plugin, pinned once with both files named, and a marketplace declared in either is known to
 * both. A marketplace declared differently in the two is two answers to one question, and the
 * plugins from it are not pinned until the project says which it means, as a server defined two
 * ways is not audited.
 */
import { relative, sep } from "node:path";
import { stableKey } from "@nulladrift/core";
import { jsonReason, parseJsonc, withoutBom } from "../config/jsonc";
import { caseLocator, severalReason } from "../lib/case-paths";
import { readProjectFile } from "../lock/files";
import type { LockClient } from "../lock/types";
import { pluginKey } from "../lock/types";
import { own } from "../lib/own";

/** The settings files read, in the order their names go into a lock, with the client each belongs to. */
export const PLUGIN_SETTINGS_FILES: ReadonlyArray<{ file: string; client: LockClient }> = [
  { file: ".claude/settings.json", client: "claude-code" },
  { file: ".github/copilot/settings.json", client: "copilot" },
];

/** A plugin the settings turn on: `enabledPlugins["name@marketplace"] === true`. */
export interface EnabledPlugin {
  /** The subject key: `plugin:name@marketplace`. */
  key: string;
  name: string;
  marketplace: string;
  /** Every settings file that enables it, in `PLUGIN_SETTINGS_FILES` order. */
  files: string[];
  /** The client of the first of them. */
  client: LockClient;
}

/** A marketplace as a settings file declares it under `extraKnownMarketplaces`. */
export interface DeclaredMarketplace {
  name: string;
  /** The `source` object, as written. */
  source: unknown;
  /** The settings file that declares it, and the client that file belongs to. */
  file: string;
  client: LockClient;
}

export interface PluginDiscovery {
  enabled: EnabledPlugin[];
  marketplaces: Map<string, DeclaredMarketplace>;
  /** Marketplaces declared differently in two files. Their plugins are not pinned. */
  conflicts: Map<string, string[]>;
  /** Settings files that exist and could not be read. Never skipped: an unread file is an unfinished audit. */
  problems: Array<{ file: string; reason: string }>;
  /** Settings files that existed and were read. */
  filesRead: string[];
}

/** Larger than any settings file. */
const MAX_SETTINGS_BYTES = 1024 * 1024;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Letters, digits, `.`, `_` and `-`, starting with a letter or digit: what Claude Code accepts on either side of the `@`. */
const ID_PART = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** `name@marketplace`, split at the last `@`, or nothing when it is not one. */
export function splitPluginId(id: string): { name: string; marketplace: string } | undefined {
  const at = id.lastIndexOf("@");
  if (at <= 0) return undefined;
  const name = id.slice(0, at);
  const marketplace = id.slice(at + 1);
  return ID_PART.test(name) && ID_PART.test(marketplace) ? { name, marketplace } : undefined;
}

/**
 * A committed JSON settings file in the repository at `projectRoot`, as `file` (its path there):
 * absent, read, or present and unreadable with the reason. Devin's config is read the same way.
 *
 * Found as a client on macOS or Windows opens it, whatever its case (`lib/case-paths.ts`), and
 * named as committed (`file` in the answer); two names for it are a problem. A symbolic link that
 * leads out of the repository is not followed.
 */
export async function readSettings(
  projectRoot: string,
  written: string,
): Promise<{ present: false } | { present: true; file: string; value: unknown } | { present: true; file: string; reason: string }> {
  const found = await caseLocator()(projectRoot, written);
  if (found.found === "several") return { present: true, file: written, reason: severalReason(found.paths, projectRoot) };
  if (found.found === "none") return { present: false };
  const file = relative(projectRoot, found.path).split(sep).join("/");
  const text = await readProjectFile(found.path, projectRoot, MAX_SETTINGS_BYTES);
  if (typeof text !== "string") {
    if (text.problem === "does not exist") return { present: false };
    return { present: true, file, reason: text.problem };
  }
  const body = withoutBom(text);
  try {
    return { present: true, file, value: JSON.parse(body) as unknown };
  } catch (strict) {
    /*
     * Leniently on a second try. Reading a file its client would refuse finds plugins the client
     * would not load, which pins more than it needs to; refusing a file its client reads would pin
     * less than it should.
     */
    try {
      return { present: true, file, value: parseJsonc(body) };
    } catch {
      return { present: true, file, reason: `not valid JSON: ${jsonReason(strict, body)}` };
    }
  }
}

export async function discoverPlugins(projectRoot: string): Promise<PluginDiscovery> {
  const enabled = new Map<string, EnabledPlugin>();
  const marketplaces = new Map<string, DeclaredMarketplace>();
  const conflicts = new Map<string, string[]>();
  const problems: PluginDiscovery["problems"] = [];
  const filesRead: string[] = [];

  for (const { file: written, client } of PLUGIN_SETTINGS_FILES) {
    const read = await readSettings(projectRoot, written);
    if (!read.present) continue;
    const file = read.file;
    if ("reason" in read) {
      problems.push({ file, reason: read.reason });
      continue;
    }
    filesRead.push(file);
    if (!isObject(read.value)) {
      problems.push({ file, reason: "not a JSON object" });
      continue;
    }
    const settings = read.value;

    /*
     * `additionalMarketplaces` is Claude Code's other spelling of the key; with both in one file it
     * reads the canonical one and ignores the alias, and so does this.
     */
    const declared = isObject(own(settings, "extraKnownMarketplaces")) ? own(settings, "extraKnownMarketplaces") : own(settings, "additionalMarketplaces");
    if (declared !== undefined && !isObject(declared)) problems.push({ file, reason: "extraKnownMarketplaces is not an object" });
    for (const [name, entry] of Object.entries(isObject(declared) ? declared : {})) {
      const source = isObject(entry) ? own(entry, "source") : undefined;
      const existing = marketplaces.get(name);
      if (existing === undefined) {
        marketplaces.set(name, { name, source, file, client });
      } else if (stableKey(existing.source ?? null) !== stableKey(source ?? null)) {
        conflicts.set(name, [existing.file, file]);
      }
    }

    const plugins = own(settings, "enabledPlugins");
    if (plugins !== undefined && !isObject(plugins)) problems.push({ file, reason: "enabledPlugins is not an object" });
    for (const [id, on] of Object.entries(isObject(plugins) ? plugins : {})) {
      // Only `true` turns a plugin on. `false` is how a project keeps one off, and nothing else is a value the clients accept.
      if (on !== true) continue;
      const parts = splitPluginId(id);
      if (!parts) {
        problems.push({ file, reason: `enabledPlugins names ${JSON.stringify(id)}, which is not a plugin id (name@marketplace)` });
        continue;
      }
      const key = pluginKey(parts.name, parts.marketplace);
      const existing = enabled.get(key);
      if (existing) existing.files.push(file);
      else enabled.set(key, { key, ...parts, files: [file], client });
    }
  }

  // Maps rather than records, so a marketplace called `constructor` or `__proto__` is a name like any other.
  return { enabled: [...enabled.values()].sort((a, b) => a.key.localeCompare(b.key)), marketplaces, conflicts, problems, filesRead };
}
