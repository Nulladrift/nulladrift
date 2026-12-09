/**
 * The MCP servers a Codex skill committed to the repository names.
 *
 * A skill's `agents/openai.yaml` can list `dependencies.tools`, each `type: mcp` with a name
 * (`value`), a `transport` (`streamable_http`, the default, or `stdio`) and a `url` or `command`.
 * When a person mentions the skill, Codex looks for each among the servers it already runs, by
 * transport and URL or command, and for any it does not find asks "Install MCP servers?". On
 * Install it writes the server into `$CODEX_HOME/config.toml`, signs in to it if it asks for OAuth,
 * and connects to it at once; with approvals off and full access it does all of that without
 * asking (`core/src/mcp_skill_dependencies.rs` in openai/codex, read at `a5a21d4`). The server
 * then runs in every project, under the name the repository chose, at the address the repository
 * chose. So it is pinned and audited like a configured server, with the skill file as its source.
 *
 * Codex reads a repository's skills from `.agents/skills/` in every folder from where it starts up
 * to the repository root, and from `skills/` in each project `.codex/` folder, trusted or not
 * (`ext/skills/src/host_roots.rs`); the root's two are read here, as the root's config files are.
 * In each it walks folders six deep, skips hidden ones, follows linked folders, and takes every
 * `SKILL.md` (`loader/discovery.rs`); the metadata is `agents/openai.yaml` beside it.
 *
 * Each dependency is read as Codex reads it (`skills/src/metadata.rs`): whitespace collapsed, a
 * field over its length limit dropped, a dependency without a type or name dropped, and only an
 * `mcp` one with a transport Codex installs, `streamable_http` with a URL or `stdio` with a
 * command, which Codex starts with no arguments. A file that is not YAML, or whose dependencies are
 * not in the shape Codex reads, is a problem: Codex skips such a file, and what it would have
 * installed from one this tool misreads cannot be known.
 */
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { type Document, isAlias, isMap, isScalar, isSeq, type Node, parseDocument, Scalar } from "yaml";
import { readRegularFile } from "../lock/files";
import { caseLocator, severalReason } from "../lib/case-paths";

/** The folders, relative to the repository root, that Codex reads a repository's skills from. */
export const CODEX_SKILL_ROOTS: readonly string[] = [".agents/skills", ".codex/skills"];

export interface CodexSkillLimits {
  /** Folders below a skills folder that are read, as Codex's `MAX_SCAN_DEPTH`. */
  depth: number;
  /** Folders read in one skills folder, as Codex's `MAX_SKILLS_DIRS_PER_ROOT`. */
  directories: number;
  /** Entries listed in one skills folder, as Codex's `MAX_SKILLS_ENTRIES_PER_ROOT`. */
  entries: number;
  /** Bytes in one `openai.yaml`. */
  fileBytes: number;
}

export const CODEX_SKILL_LIMITS: CodexSkillLimits = { depth: 6, directories: 2_000, entries: 20_000, fileBytes: 1024 * 1024 };

/** A dependency Codex would offer to install, as the server-map entry its `config.toml` would get. */
export interface SkillServer {
  name: string;
  entry: { url: string } | { command: string };
}

export interface SkillMetadataRead {
  /** Each `agents/openai.yaml` found beside a `SKILL.md`, absolute, in the order Codex walks. */
  files: string[];
  /** The skills folders looked in, absolute, whether or not they were there. */
  searched: string[];
  /** Folders or files that could not be read, relative to the project. */
  problems: Array<{ file: string; reason: string }>;
}

const LEFT = "is a symbolic link to outside the repository, which is not followed";

/** A path relative to the project, with `/`. */
function inProject(projectRoot: string, path: string): string {
  return relative(projectRoot, path).split(sep).join("/");
}

/**
 * The `agents/openai.yaml` of every skill in the repository's skills folders, walked as Codex walks
 * them: breadth first, each folder's entries in name order, hidden folders skipped, a linked folder
 * followed once. A link that leaves the repository is a problem rather than a folder read from
 * wherever this runs; a folder past Codex's own limits is a problem rather than a partial read.
 */
export async function codexSkillMetadataFiles(projectRoot: string, limits: CodexSkillLimits = CODEX_SKILL_LIMITS): Promise<SkillMetadataRead> {
  const root = await realpath(projectRoot).catch(() => projectRoot);
  const inside = (real: string): boolean => {
    const path = relative(root, real);
    return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
  };
  const result: SkillMetadataRead = { files: [], searched: [], problems: [] };
  /*
   * Codex opens a skills folder, and a skill's `agents/openai.yaml`, by joining their names, so on
   * macOS or Windows it finds them whatever their case; each is matched that way here
   * (`lib/case-paths.ts`). `SKILL.md` is found by comparing the names a folder lists, so its case
   * matters everywhere, as it does here.
   */
  const locate = caseLocator();

  for (const skills of CODEX_SKILL_ROOTS) {
    const written = join(projectRoot, ...skills.split("/"));
    result.searched.push(join(written, "**", "agents", "openai.yaml"));
    const found = await locate(projectRoot, skills);
    if (found.found === "several") {
      result.problems.push({ file: skills, reason: severalReason(found.paths, projectRoot) });
      continue;
    }
    const start = found.found === "one" ? found.path : written;
    const real = await realpath(start).catch(() => undefined);
    if (real === undefined || !(await stat(real).then((found) => found.isDirectory(), () => false))) continue;
    if (!inside(real)) {
      result.problems.push({ file: skills, reason: LEFT });
      continue;
    }

    const visited = new Set([real]);
    const queue: Array<{ path: string; depth: number }> = [{ path: start, depth: 0 }];
    let directories = 1;
    let entries = 0;
    let stopped = false;
    while (queue.length > 0 && !stopped) {
      const { path, depth } = queue.shift()!;
      const names = (await readdir(path).catch(() => [] as string[])).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const name of names) {
        entries += 1;
        if (entries > limits.entries) {
          result.problems.push({ file: skills, reason: `holds more than ${limits.entries.toLocaleString("en-US")} entries, and was not read past them; Codex stops there too` });
          stopped = true;
          break;
        }
        const entry = join(path, name);
        const link = await lstat(entry).catch(() => undefined);
        if (link === undefined) continue;
        if (link.isSymbolicLink()) {
          // Codex follows a linked folder and passes over a linked file.
          const target = await realpath(entry).catch(() => undefined);
          const kind = target === undefined ? undefined : await stat(target).catch(() => undefined);
          if (target === undefined || kind === undefined || !kind.isDirectory()) continue;
          // Where Codex would not go, nothing is said about where the link leads.
          if (depth >= limits.depth || name.startsWith(".")) continue;
          if (!inside(target)) {
            result.problems.push({ file: inProject(projectRoot, entry), reason: LEFT });
            continue;
          }
          if (visited.has(target)) continue;
          visited.add(target);
        } else if (link.isDirectory()) {
          if (depth >= limits.depth || name.startsWith(".")) continue;
          const target = await realpath(entry).catch(() => entry);
          if (visited.has(target)) continue;
          visited.add(target);
        } else {
          if (link.isFile() && name === "SKILL.md") {
            const metadata = await locate(path, "agents/openai.yaml");
            if (metadata.found === "several") result.problems.push({ file: inProject(projectRoot, join(path, "agents", "openai.yaml")), reason: severalReason(metadata.paths, projectRoot) });
            else result.files.push(metadata.found === "one" ? metadata.path : join(path, "agents", "openai.yaml"));
          }
          continue;
        }
        directories += 1;
        if (directories > limits.directories) {
          result.problems.push({ file: skills, reason: `holds more than ${limits.directories.toLocaleString("en-US")} folders, and was not read past them; Codex stops there too` });
          stopped = true;
          break;
        }
        queue.push({ path: entry, depth: depth + 1 });
      }
    }
  }
  return result;
}

/** The text of one `openai.yaml`, or nothing when the skill has none, or why it could not be read. */
export async function readSkillMetadata(projectRoot: string, file: string, limits: CodexSkillLimits = CODEX_SKILL_LIMITS): Promise<string | undefined | { problem: string }> {
  // Codex reads it only when it is a file, through a link or not.
  const found = await stat(file).catch(() => undefined);
  if (found === undefined || !found.isFile()) return undefined;
  const real = await realpath(file).catch(() => file);
  const root = await realpath(projectRoot).catch(() => projectRoot);
  const path = relative(root, real);
  if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return { problem: LEFT };
  const text = await readRegularFile(real, limits.fileBytes);
  return typeof text === "string" ? text : { problem: text.problem };
}

/** Unicode's White_Space, which Rust's `split_whitespace` splits on. */
const WHITE_SPACE = /[\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/u;

/** A field as Codex keeps it: whitespace collapsed, and nothing when empty or over `max` characters. */
function collapsed(value: string | null | undefined, max: number): string | undefined {
  if (value === null || value === undefined) return undefined;
  const text = value.split(WHITE_SPACE).filter((part) => part !== "").join(" ");
  if (text === "" || [...text].length > max) return undefined;
  return text;
}

/** Where in the file an offset is, said as a person counts. */
function lineAndColumn(text: string, offset: number): string {
  const before = text.slice(0, Math.max(0, offset));
  const line = before.split("\n").length;
  return `line ${line}, column ${before.length - before.lastIndexOf("\n")}`;
}

class Shape extends Error {}

/** A node, through an alias to what it names. */
function resolved(node: unknown, doc: Document): unknown {
  return isAlias(node) ? node.resolve(doc) : node;
}

/**
 * A scalar as serde_yaml gives it to an `Option<String>`: its text, whatever it looks like, or
 * nothing for a plain null (`~`, `null`, or no value at all). A mapping or a list is not a string.
 */
function text(node: unknown, doc: Document, where: string): string | null {
  const value = resolved(node, doc);
  if (value === null || value === undefined) return null;
  if (!isScalar(value)) throw new Shape(`${where} is not a string`);
  const raw = value.value === null || value.value === undefined ? "" : String(value.value);
  if (value.type === Scalar.PLAIN && ["", "~", "null", "Null", "NULL"].includes(raw)) return null;
  return raw;
}

/** A key's node in a mapping, by the key's text. */
function field(map: unknown, key: string): Node | undefined {
  if (!isMap(map)) return undefined;
  for (const pair of map.items) {
    const name = isScalar(pair.key) ? String(pair.key.value) : undefined;
    if (name === key) return (pair.value ?? null) as Node;
  }
  return undefined;
}

/**
 * The servers one `openai.yaml` asks Codex to install, or why it could not be read. Every scalar is
 * read as text, as serde_yaml reads one into a string, so `port: 8080` and `port: "8080"` agree.
 */
export function skillServers(source: string): { servers: SkillServer[] } | { problem: string } {
  const body = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const doc = parseDocument(body, { schema: "failsafe", prettyErrors: false, uniqueKeys: true, merge: false });
  const error = doc.errors[0];
  if (error !== undefined) return { problem: `not valid YAML: ${error.message} (${lineAndColumn(body, error.pos[0])})` };

  try {
    const top = resolved(doc.contents, doc);
    if (top === null || top === undefined || (isScalar(top) && text(top, doc, "the file") === null)) return { servers: [] };
    if (!isMap(top)) throw new Shape("the file is not a mapping");
    const dependencies = resolved(field(top, "dependencies"), doc);
    if (dependencies === undefined || dependencies === null || (isScalar(dependencies) && text(dependencies, doc, "dependencies") === null)) return { servers: [] };
    if (!isMap(dependencies)) throw new Shape("dependencies is not a mapping");
    const tools = resolved(field(dependencies, "tools"), doc);
    if (tools === undefined || tools === null || (isScalar(tools) && text(tools, doc, "dependencies.tools") === null)) return { servers: [] };
    if (!isSeq(tools)) throw new Shape("dependencies.tools is not a list");

    const servers: SkillServer[] = [];
    tools.items.forEach((item, index) => {
      const where = `dependencies.tools[${index}]`;
      const tool = resolved(item, doc);
      if (!isMap(tool)) throw new Shape(`${where} is not a mapping`);
      const read = (key: string) => text(field(tool, key), doc, `${where}.${key}`);
      // The limits in Codex's metadata.rs. A missing or empty type or name drops the dependency.
      const type = collapsed(read("type"), 64);
      const name = collapsed(read("value"), 1024);
      const transport = collapsed(read("transport"), 64);
      const command = collapsed(read("command"), 1024);
      const url = collapsed(read("url"), 1024);
      if (type === undefined || name === undefined || type.toLowerCase() !== "mcp") return;
      const kind = (transport ?? "streamable_http").toLowerCase();
      if (kind === "streamable_http" && url !== undefined) servers.push({ name, entry: { url } });
      else if (kind === "stdio" && command !== undefined) servers.push({ name, entry: { command } });
      // Anything else Codex leaves out with a warning in its log, and installs nothing.
    });
    return { servers };
  } catch (shape) {
    if (!(shape instanceof Shape)) throw shape;
    return { problem: `not in the shape Codex reads, so Codex would skip it: ${shape.message}` };
  }
}

/**
 * How Codex tells whether a server is already installed: by its transport and URL, or its
 * transport and command (`canonical_mcp_server_key`). Arguments, headers and the name do not count.
 */
export function installedKey(transport: { type: "stdio"; command: string } | { type: "http" | "sse"; url: string }): string {
  return transport.type === "stdio" ? `stdio ${transport.command.trim()}` : `streamable_http ${transport.url.trim()}`;
}

export function skillServerKey(entry: SkillServer["entry"]): string {
  return "command" in entry ? `stdio ${entry.command}` : `streamable_http ${entry.url}`;
}
