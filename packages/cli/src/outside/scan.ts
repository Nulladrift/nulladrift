/**
 * Content from outside the repository that a project's committed files name and `mcp.lock` does not
 * pin. Information only, for `init` and `check`.
 *
 * Three kinds, each read from the project's own files as its client reads them:
 * - **Zed's dev container extensions.** `customizations.zed.extensions` in a dev container config
 *   is a list of extension ids. Zed installs each one when it opens the container, at its latest
 *   version (`install_latest_extension`), and updates installed extensions when it starts unless a
 *   user's own settings say not to. A name is all the config holds, so there is nothing to pin.
 *   Read from where Zed finds configs: `.devcontainer/devcontainer.json`, `.devcontainer.json` and
 *   `.devcontainer/<folder>/devcontainer.json`, as JSON with comments and trailing commas.
 * - **Gemini CLI's remote subagents.** A Markdown file in `.gemini/agents/` whose YAML front matter
 *   gives an `agent_card_url` (one agent, or a list of them) names an agent that runs somewhere
 *   else. Gemini CLI fetches its card from that URL when it loads the agent, so what the agent says
 *   it does can change with no commit here. Only the URL's host is reported; nothing is fetched.
 * - **`skills-lock.json`**, which the `skills` CLI writes at the root for the skills it installs
 *   into `.agents/skills/`. It already records each skill's commit and content hash, so it is a
 *   lockfile of its own: this says it is there and how many skills it pins, and nothing more.
 *
 * Nothing here writes to the lock or changes an exit code. Every read is bounded: a regular file of
 * at most 1 MB through `readRegularFile`, a symbolic link only while it stays inside the project (one
 * that leaves is named and not read), and the whole scan stops after a number of folder entries,
 * files and bytes, and says where.
 */
import { readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { jsonReason, parseJsonc, withoutBom } from "../config/jsonc";
import { readRegularFile } from "../lock/files";
import { own } from "../lib/own";

/** One dev container config's Zed extensions, each named once, in the order the file names them. */
export interface ZedExtensions {
  /** The config, relative to the project, with `/`. */
  file: string;
  extensions: string[];
  /** How many more were named and not listed. Absent when none were left out. */
  more?: number;
}

/** A remote subagent: its `name`, and the host of its `agent_card_url` when it has one this could read. */
export interface GeminiRemoteAgent {
  name?: string;
  host?: string;
}

/** One agent file's remote subagents. */
export interface GeminiRemoteAgents {
  file: string;
  agents: GeminiRemoteAgent[];
  /** How many more were named and not listed. Absent when none were left out. */
  more?: number;
}

/** `outsideSources` in `check --json`; the field names are a contract. */
export interface OutsideSources {
  zedExtensions: ZedExtensions[];
  geminiRemoteAgents: GeminiRemoteAgents[];
  /** Present when the project has a `skills-lock.json` that could be read: how many skills it pins. */
  skillsLock?: { file: string; skills: number };
  /** Files found and not read, and why, said as the end of a sentence about the file. */
  notRead: Array<{ file: string; reason: string }>;
  /** Where a limit on the whole scan stopped it, when one did, said to follow "The scan". */
  stopped?: string;
}

export interface OutsideLimits {
  /** Entries looked at in one folder. */
  entries: number;
  /** Files read. */
  files: number;
  /** Bytes in one file; a larger one is named and not read. */
  fileBytes: number;
  /** Bytes read in all. */
  totalBytes: number;
  /** Extensions or agents listed for one file; the rest are counted. */
  listedPerFile: number;
  /** Characters kept of one name or host; a longer one is cut and ends in `…`. */
  nameLength: number;
}

export const OUTSIDE_LIMITS: OutsideLimits = {
  entries: 1_000,
  files: 1_000,
  fileBytes: 1024 * 1024,
  totalBytes: 16 * 1024 * 1024,
  listedPerFile: 50,
  nameLength: 200,
};

/** Where Zed looks for a dev container config, the default first. Subfolders of `.devcontainer/` are added as found. */
export const DEVCONTAINER_FILES: readonly string[] = [".devcontainer/devcontainer.json", ".devcontainer.json"];
export const GEMINI_AGENTS_FOLDER = ".gemini/agents";
export const SKILLS_LOCK_FILE = "skills-lock.json";

const LEFT = "is a symbolic link to outside the repository, which is not followed";

/**
 * Gemini CLI's own pattern for front matter (`FRONTMATTER_REGEX` in its skill loader): a byte order
 * mark, then `---` on the first line, through the next line that is `---`.
 */
const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n[\s\S]*)?$/;

class Stop extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Bytes as a person reads them, in whole megabytes from one up. */
function megabytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

function count(value: number): string {
  return value.toLocaleString("en-US");
}

/** A name somebody else chose, kept whole up to the limit, by code point. */
function capped(text: string, limit: number): string {
  const points = [...text];
  return points.length <= limit ? text : `${points.slice(0, limit - 1).join("")}…`;
}

/**
 * The scan, which never throws: it is information beside the verdict, so a failure here is said and
 * the verdict stands.
 */
export async function scanOutsideSources(projectRoot: string, limits: OutsideLimits = OUTSIDE_LIMITS): Promise<OutsideSources> {
  try {
    return await scan(projectRoot, limits);
  } catch (error) {
    return { zedExtensions: [], geminiRemoteAgents: [], notRead: [], stopped: `stopped on an error: ${(error as Error).message}` };
  }
}

async function scan(projectRoot: string, limits: OutsideLimits): Promise<OutsideSources> {
  const root = await realpath(projectRoot).catch(() => resolve(projectRoot));
  const inside = (real: string): boolean => {
    const path = relative(root, real);
    return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  };

  const result: OutsideSources = { zedExtensions: [], geminiRemoteAgents: [], notRead: [] };
  const seen = new Set<string>();
  let files = 0;
  let bytes = 0;

  /*
   * Where a path really is, or nothing when there is nothing there: a missing file, or a link to
   * one, which no client can load either. A path that leaves the project is named and not read.
   */
  const locate = async (file: string): Promise<{ real: string; directory: boolean } | undefined> => {
    const real = await realpath(join(projectRoot, file)).catch(() => undefined);
    if (real === undefined) return undefined;
    const found = await stat(real).catch(() => undefined);
    if (found === undefined) return undefined;
    if (!inside(real)) {
      result.notRead.push({ file, reason: LEFT });
      return undefined;
    }
    return { real, directory: found.isDirectory() };
  };

  /** A file's text, each real file once, within the limits; or nothing, with why when there is a why. */
  const read = async (file: string, real: string): Promise<string | undefined> => {
    if (seen.has(real)) return undefined;
    seen.add(real);
    if (files >= limits.files) throw new Stop(`stopped after ${count(limits.files)} files; ${file} and what was left were not read`);
    const text = await readRegularFile(real, limits.fileBytes);
    if (typeof text !== "string") {
      result.notRead.push({ file, reason: text.problem });
      return undefined;
    }
    files += 1;
    bytes += Buffer.byteLength(text, "utf8");
    if (bytes > limits.totalBytes) throw new Stop(`stopped after ${megabytes(limits.totalBytes)}; ${file} and what was left were not read`);
    return text;
  };

  /** A folder's entry names, sorted, within the limit on entries. */
  const list = async (folder: string, real: string): Promise<Array<{ name: string; file: boolean }>> => {
    const entries = await readdir(real, { withFileTypes: true }).catch(() => []);
    if (entries.length > limits.entries) throw new Stop(`stopped at ${folder}, which holds more than ${count(limits.entries)} entries; it was not read`);
    return entries.map((entry) => ({ name: entry.name, file: entry.isFile() })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  };

  try {
    // Zed: the default config, the one at the root, then one per subfolder of `.devcontainer/`.
    const folder = await locate(".devcontainer");
    // A `.devcontainer` that leaves the project is named once, not once for each file in it.
    const configs = DEVCONTAINER_FILES.filter((file) => folder !== undefined || !file.startsWith(".devcontainer/"));
    if (folder?.directory) {
      for (const entry of await list(".devcontainer", folder.real)) {
        if (entry.name !== "devcontainer.json") configs.push(`.devcontainer/${entry.name}/devcontainer.json`);
      }
    }
    for (const file of configs) {
      const found = await locate(file);
      if (found === undefined || found.directory) continue;
      const text = await read(file, found.real);
      if (text === undefined) continue;
      const extensions = zedExtensions(file, text, result.notRead);
      if (extensions.length === 0) continue;
      const listed = extensions.slice(0, limits.listedPerFile).map((name) => capped(name, limits.nameLength));
      const more = extensions.length - listed.length;
      result.zedExtensions.push({ file, extensions: listed, ...(more > 0 ? { more } : {}) });
    }

    // Gemini CLI: the Markdown files directly in `.gemini/agents/`, as it lists them.
    const agents = await locate(GEMINI_AGENTS_FOLDER);
    if (agents?.directory) {
      for (const entry of await list(GEMINI_AGENTS_FOLDER, agents.real)) {
        // Gemini CLI loads a regular file whose name ends `.md` and does not start with `_`; a link is not one.
        if (!entry.file || !entry.name.endsWith(".md") || entry.name.startsWith("_")) continue;
        const file = `${GEMINI_AGENTS_FOLDER}/${entry.name}`;
        const text = await read(file, join(agents.real, entry.name));
        if (text === undefined) continue;
        const remote = remoteAgents(text).map((agent) => ({
          ...(agent.name !== undefined ? { name: capped(agent.name, limits.nameLength) } : {}),
          ...(agent.host !== undefined ? { host: capped(agent.host, limits.nameLength) } : {}),
        }));
        if (remote.length === 0) continue;
        const listed = remote.slice(0, limits.listedPerFile);
        const more = remote.length - listed.length;
        result.geminiRemoteAgents.push({ file, agents: listed, ...(more > 0 ? { more } : {}) });
      }
    }

    // `skills-lock.json` at the root: there, and how many skills it pins.
    const lock = await locate(SKILLS_LOCK_FILE);
    if (lock !== undefined && !lock.directory) {
      const text = await read(SKILLS_LOCK_FILE, lock.real);
      if (text !== undefined) {
        const skills = skillsLockCount(text);
        if (typeof skills === "number") result.skillsLock = { file: SKILLS_LOCK_FILE, skills };
        else result.notRead.push({ file: SKILLS_LOCK_FILE, reason: skills.problem });
      }
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    result.stopped = error.message;
  }

  const byFile = <T extends { file: string }>(a: T, b: T): number => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  // In the order `--json` documents, whatever order they were found in.
  return {
    zedExtensions: result.zedExtensions.sort(byFile),
    geminiRemoteAgents: result.geminiRemoteAgents.sort(byFile),
    ...(result.skillsLock !== undefined ? { skillsLock: result.skillsLock } : {}),
    notRead: result.notRead.sort(byFile),
    ...(result.stopped !== undefined ? { stopped: result.stopped } : {}),
  };
}

/**
 * The extension ids a dev container config names for Zed, each once. Zed reads the file as JSON with
 * comments and trailing commas, and the list as strings; anything else in it is not an id.
 */
export function zedExtensions(file: string, text: string, notRead: OutsideSources["notRead"]): string[] {
  let value: unknown;
  try {
    value = parseJsonc(withoutBom(text));
  } catch (error) {
    notRead.push({ file, reason: `is not valid JSON: ${jsonReason(error, withoutBom(text))}` });
    return [];
  }
  const customizations = isObject(value) ? own(value, "customizations") : undefined;
  const zed = isObject(customizations) ? own(customizations, "zed") : undefined;
  const extensions = isObject(zed) ? own(zed, "extensions") : undefined;
  if (!Array.isArray(extensions)) return [];
  return [...new Set(extensions.filter((name): name is string => typeof name === "string" && name.trim() !== ""))];
}

/** How many skills a `skills-lock.json` pins: the entries of its `skills` map. */
export function skillsLockCount(text: string): number | { problem: string } {
  let value: unknown;
  try {
    // The skills CLI reads it with `JSON.parse`: no comments.
    value = JSON.parse(withoutBom(text));
  } catch (error) {
    return { problem: `is not valid JSON: ${jsonReason(error, withoutBom(text))}` };
  }
  const skills = isObject(value) ? own(value, "skills") : undefined;
  if (!isObject(skills)) return { problem: "has no skills map, so it is not a lockfile the skills CLI wrote" };
  return Object.keys(skills).length;
}

/*
 * The front matter of a Gemini CLI agent file, read for the few keys that say whether it names a
 * remote agent: `kind`, `name` and `agent_card_url`. Not a YAML parser, and it does not need to be
 * one, since this only reports: it reads the block form Gemini CLI's documentation writes (a
 * mapping, or a list of mappings), with plain, single-quoted and double-quoted values. A file that
 * names `agent_card_url` in a form this does not read is still reported, as an agent whose name and
 * host could not be read, rather than passed over in silence.
 */

/** A value this could not read: a block scalar, an alias, a flow collection, a tag. */
const UNREADABLE = Symbol("unreadable");
type Scalar = string | typeof UNREADABLE;

interface FrontmatterEntry {
  values: Map<string, Scalar>;
  /** Written in a form this does not read, such as `- { kind: remote, ... }`. */
  opaque?: string;
}

function indentation(line: string): number {
  return line.length - line.trimStart().length;
}

/** A value after `key:`, or UNREADABLE. An empty value starts a block, which none of these keys takes. */
function scalar(raw: string): Scalar {
  const text = raw.trim();
  if (text === "" || /^[|>&*!{[]/.test(text)) return UNREADABLE;
  if (text.startsWith("'")) {
    const match = /^'((?:[^']|'')*)'\s*(?:#.*)?$/.exec(text);
    return match ? match[1]!.replace(/''/g, "'") : UNREADABLE;
  }
  if (text.startsWith('"')) {
    const match = /^("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/.exec(text);
    if (!match) return UNREADABLE;
    try {
      return JSON.parse(match[1]!) as string;
    } catch {
      return UNREADABLE;
    }
  }
  // A plain value ends at a comment, which starts with `#` after a space.
  return text.replace(/\s+#.*$/, "").trim();
}

const KEY = /^([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/;

/** The top-level entries of the front matter: one mapping, or each mapping of a list. */
function frontmatterEntries(yaml: string): FrontmatterEntry[] {
  const lines = yaml.split(/\r?\n/).filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
  if (lines.length === 0) return [];
  const first = lines[0]!;
  const listAt = /^\s*-(?:\s|$)/.test(first) ? indentation(first) : undefined;

  const entries: FrontmatterEntry[] = [];
  // A mapping is one entry; a list starts one at each `-`.
  let current: FrontmatterEntry | undefined = listAt === undefined ? { values: new Map() } : undefined;
  if (current !== undefined) entries.push(current);
  // Where this entry's own keys start; a line further in belongs to one of them.
  let keysAt: number | undefined;
  const take = (entry: FrontmatterEntry, text: string): void => {
    const match = KEY.exec(text);
    if (match && !entry.values.has(match[1]!)) entry.values.set(match[1]!, scalar(match[2] ?? ""));
  };

  for (const line of lines) {
    const at = indentation(line);
    const item = listAt !== undefined && at === listAt ? /^-(?:[ \t]+(.*)|[ \t]*)$/.exec(line.slice(at)) : null;
    if (item) {
      current = { values: new Map() };
      entries.push(current);
      const rest = item[1] ?? "";
      // The keys of this item sit where the first one does, after the `- `, or on the lines below.
      keysAt = rest === "" ? undefined : line.length - rest.length;
      if (rest === "") continue;
      if (KEY.test(rest)) take(current, rest);
      else current.opaque = rest;
      continue;
    }
    if (current === undefined) continue;
    if (current.opaque !== undefined) {
      current.opaque += `\n${line}`;
      continue;
    }
    keysAt ??= at;
    if (at === keysAt) take(current, line.slice(at));
  }
  return entries;
}

/** The remote subagents an agent file names: an entry with an `agent_card_url`, of `kind: remote` or no kind. */
export function remoteAgents(text: string): GeminiRemoteAgent[] {
  const match = FRONTMATTER.exec(text);
  if (!match) return [];
  const yaml = match[1] ?? "";
  const names = /(?:^|[\s{,'"])agent_card_url['"]?[ \t]*:/m;
  const agents: GeminiRemoteAgent[] = [];
  // Whether any entry was read as naming a card URL, remote or not.
  let read = false;
  for (const entry of frontmatterEntries(yaml)) {
    if (entry.opaque !== undefined) {
      if (!names.test(entry.opaque)) continue;
      read = true;
      agents.push({});
      continue;
    }
    if (!entry.values.has("agent_card_url")) continue;
    read = true;
    const kind = entry.values.get("kind");
    if (typeof kind === "string" && kind !== "remote") continue;
    const name = entry.values.get("name");
    const url = entry.values.get("agent_card_url");
    agents.push({ ...(typeof name === "string" && name !== "" ? { name } : {}), ...(typeof url === "string" ? hostOf(url) : {}) });
  }
  // Named, and in a form none of the above read: said, with nothing known about it.
  if (!read && names.test(yaml)) agents.push({});
  return agents;
}

/** The host of a URL, with its port, and never the rest: a path or query can carry a token. */
function hostOf(url: string): { host?: string } {
  try {
    const host = new URL(url).host;
    return host === "" ? {} : { host };
  } catch {
    return {};
  }
}
