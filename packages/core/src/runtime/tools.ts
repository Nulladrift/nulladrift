/**
 * A live tool listing against `mcp.lock`, inside an agent.
 *
 * `nulladrift check` compares a server's tools with the lock when a build runs. An agent that
 * connects to the same server later is handed whatever the server lists at that moment, and
 * nothing compares it. This does, with the same engine: the tools are locked by the builder the
 * collector uses (`lock/members`) and diffed by `diffLockfiles`, so a change found here has the
 * kind, severity and wording `check` gives it.
 *
 * It reports and never alters. What to do about a changed tool is the caller's decision; the
 * adapters in `adapters/` only log by default. Tools only: a framework's tool hook sees the tool
 * list, not the server's instructions, resources or prompts, which `check` in CI still covers.
 */
import { diffLockfiles } from "../diff/index";
import type { Change } from "../diff/types";
import { byName, lockTool, type ToolInput } from "../lock/members";
import { reseal } from "../lock/reseal";
import { LOCKFILE_VERSION, type LockedMcpServer, type LockedTool, type Lockfile } from "../lock/types";

/** A listing as an MCP client returns it: the `tools/list` result, or its `tools` array. */
export type ToolListing = readonly ToolInput[] | { readonly tools: readonly ToolInput[]; readonly nextCursor?: string };

export interface ToolCheck {
  /** The server's name in `mcp.lock`. */
  server: string;
  /** False when the lock has no server of that name, so every tool is unapproved. */
  pinned: boolean;
  /** Tools listed exactly as the lock pins them. */
  approved: string[];
  /** Tools the lock pins under the same name, listed differently. */
  changed: string[];
  /** Tools the lock does not pin at all. */
  added: string[];
  /** Pinned tools missing from the listing. Only reported for a complete listing. */
  removed: string[];
  /**
   * Whether the listing was the whole list. A page with a `nextCursor` is not, and a tool missing
   * from one page has not been removed.
   */
  complete: boolean;
  /** Every change, as `check` would report it, with `member` naming the tool. */
  changes: Change[];
  /**
   * Tools whose definition could not be read (nested too deep, a malformed field), with why. Each
   * is also counted as changed or added: a definition nothing can compare is not an approved one.
   */
  unreadable?: Array<{ tool: string; reason: string }>;
}

export interface ToolCheckOptions {
  /** Overrides what the listing says about itself: false for one page of several. */
  complete?: boolean;
}

/** The server entry of that name, or undefined. Only MCP servers carry tools. */
export function lockedServer(lock: Lockfile, server: string): LockedMcpServer | undefined {
  if (!Object.hasOwn(lock.subjects ?? {}, server)) return undefined;
  const subject = lock.subjects[server];
  return subject?.kind === "mcp-server" ? subject : undefined;
}

function toolsOf(listing: ToolListing): { tools: readonly ToolInput[]; complete: boolean } {
  if (Array.isArray(listing)) return { tools: listing as readonly ToolInput[], complete: true };
  const page = listing as { tools?: readonly ToolInput[]; nextCursor?: string };
  return { tools: page.tools ?? [], complete: page.nextCursor === undefined || page.nextCursor === "" };
}

/** Compares a server's live tools with what `mcp.lock` pins for it. */
export function checkTools(lock: Lockfile, server: string, listing: ToolListing, options: ToolCheckOptions = {}): ToolCheck {
  const { tools, complete: listed } = toolsOf(listing);
  const complete = options.complete ?? listed;
  const stored = lockedServer(lock, server);
  const names = [...new Set(tools.map((tool) => String(tool.name)))].sort();

  if (!stored) {
    return { server, pinned: false, approved: [], changed: [], added: names, removed: [], complete, changes: [] };
  }
  /*
   * Compared with the lock's contents, not the digests stored beside them. A lock whose readable
   * entry is benign and whose digest is a poisoned tool's would otherwise approve the poisoned one;
   * `check` refuses such a lock, and a lock read straight off disk inside an agent was never checked.
   */
  const locked = reseal(stored) as LockedMcpServer;

  const ignored = lock.policy?.ignoreMetaPrefixes ?? [];
  // One hostile definition is one unreadable tool, not an exception in the agent that lost every tool.
  const unreadable: Array<{ tool: string; reason: string }> = [];
  const read: LockedTool[] = [];
  for (const tool of tools) {
    try {
      read.push(lockTool(tool, ignored));
    } catch (error) {
      unreadable.push({ tool: String(tool.name), reason: error instanceof Error ? error.message : String(error) });
    }
  }
  const live = byName(read);
  const pinned = locked.tools ?? [];
  const pinnedByName = new Map<string, Set<string>>();
  for (const tool of pinned) pinnedByName.set(tool.name, (pinnedByName.get(tool.name) ?? new Set()).add(tool.digest));

  /*
   * A partial listing keeps the pinned tools it did not reach, so the engine does not read their
   * absence as removal. A complete one stands as it is.
   */
  const liveNames = new Set(live.map((tool) => tool.name));
  const unreadableNames = new Set(unreadable.map((entry) => entry.tool));
  // A tool listed but unreadable is not removed either: it is reported as unreadable, below.
  const compared: LockedTool[] = byName([...live, ...pinned.filter((tool) => !liveNames.has(tool.name) && (!complete || unreadableNames.has(tool.name)))]);

  // Everything but the tools as the lock has them, and a digest that differs so the engine looks.
  const after: LockedMcpServer = { ...locked, tools: compared.length > 0 ? compared : undefined, digest: `${locked.digest}:live` };
  const changes = diffLockfiles(
    { lockfileVersion: LOCKFILE_VERSION, subjects: { [server]: locked } },
    { lockfileVersion: LOCKFILE_VERSION, subjects: { [server]: after } },
  );

  const approved: string[] = [];
  const changed: string[] = [];
  const added: string[] = [];
  for (const name of names) {
    const digests = pinnedByName.get(name);
    if (!digests) added.push(name);
    else if (!unreadableNames.has(name) && live.filter((tool) => tool.name === name).every((tool) => digests.has(tool.digest))) approved.push(name);
    else changed.push(name);
  }
  const removed = complete ? [...pinnedByName.keys()].filter((name) => !liveNames.has(name) && !unreadableNames.has(name)).sort() : [];

  return { server, pinned: true, approved, changed, added, removed, complete, changes, ...(unreadable.length > 0 ? { unreadable } : {}) };
}

/** True when the listing differs from the lock in any way: a changed, added or removed tool. */
export function hasToolDrift(check: ToolCheck): boolean {
  return !check.pinned || check.changed.length > 0 || check.added.length > 0 || check.removed.length > 0;
}

/**
 * Text a server chose, made safe for one log line: control characters, and the line and paragraph
 * separators, written as `\u` escapes. A tool name with ESC or CR in it could otherwise erase or
 * forge the warning it appears in.
 */
export function printable(text: string): string {
  let out = "";
  for (const character of text) {
    const code = character.codePointAt(0)!;
    out += code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 ? `\\u${code.toString(16).padStart(4, "0")}` : character;
  }
  return out;
}

/** One line per finding, for a log. Empty when the listing matches the lock. */
export function describeToolCheck(check: ToolCheck): string[] {
  const server = printable(check.server);
  if (!check.pinned) return [`nulladrift: ${server} is not in mcp.lock; none of its ${check.added.length} tool(s) is approved`];
  return [
    ...check.changes.map((change) => `nulladrift: ${server}: ${change.severity} ${change.kind}${change.member ? ` ${printable(change.member)}` : ""}: ${printable(change.summary)}`),
    ...(check.unreadable ?? []).map((entry) => `nulladrift: ${server}: tool ${printable(entry.tool)} could not be read, so it is not approved: ${printable(entry.reason)}`),
  ];
}
