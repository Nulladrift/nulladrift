/**
 * A live listing, item by item, against `mcp.lock`: which items the lock approves, so that the
 * rest can be withheld.
 *
 * `checkTools` answers "does this listing differ from the lock?" for an agent that only reports.
 * Something that withholds needs an answer per item, for every list a server has: tools, prompts,
 * resources and resource templates, and the server's instructions. The comparison is the one
 * `check` makes: each item is built into its lock entry by the collector's builder and compared by
 * digest with the lock's own entries resealed, so a lock whose stored digests lie approves nothing
 * its readable entries do not describe; and what is withheld is described by `diffLockfiles`, in
 * `check`'s words.
 *
 * An item passes when the lock pins exactly that definition under its key for the server, or for
 * one of the server's credential profiles (`policy.credentials`): a profile is the same server read
 * with another credential, and its reading was reviewed like the server's own.
 */
import { diffLockfiles } from "../diff/index";
import { SEVERITY, type Change } from "../diff/types";
import { byName, lockPrompt, lockResource, lockResourceTemplate, lockTool, type PromptInput, type ResourceInput, type ResourceTemplateInput, type ToolInput } from "../lock/members";
import { reseal } from "../lock/reseal";
import { LOCKFILE_VERSION, type LockedMcpServer, type LockedMember, type Lockfile } from "../lock/types";
import { lockedServer } from "./tools";

/** The lists a server answers, by the field of a lock entry that pins each. */
export type ListName = "tools" | "prompts" | "resources" | "resourceTemplates";

/** The method that lists each, and the field of its result that holds the items. */
export const LISTS: Readonly<Record<ListName, { method: string; field: string; noun: string }>> = {
  tools: { method: "tools/list", field: "tools", noun: "tool" },
  prompts: { method: "prompts/list", field: "prompts", noun: "prompt" },
  resources: { method: "resources/list", field: "resources", noun: "resource" },
  resourceTemplates: { method: "resources/templates/list", field: "resourceTemplates", noun: "resource template" },
};

/** What an item is matched by: its name, its URI, or its URI template. */
const KEY: Readonly<Record<ListName, string>> = { tools: "name", prompts: "name", resources: "uri", resourceTemplates: "uriTemplate" };

function build(list: ListName, item: unknown, ignored: readonly string[]): LockedMember {
  switch (list) {
    case "tools":
      return lockTool(item as ToolInput, ignored);
    case "prompts":
      return lockPrompt(item as PromptInput, ignored);
    case "resources":
      return lockResource(item as ResourceInput, ignored);
    case "resourceTemplates":
      return lockResourceTemplate(item as ResourceTemplateInput, ignored);
  }
}

function pinnedMembers(entry: LockedMcpServer, list: ListName): readonly LockedMember[] {
  return (entry[list] ?? []) as readonly LockedMember[];
}

const keyOf = (list: ListName, member: unknown): string | undefined => {
  if (member === null || typeof member !== "object" || Array.isArray(member)) return undefined;
  const value = (member as Record<string, unknown>)[KEY[list]];
  return typeof value === "string" ? value : undefined;
};

/**
 * The entries whose items a listing of `server` may match: the server's own, and each of its
 * credential profiles, every one resealed from its readable content.
 */
export function approvingEntries(lock: Lockfile, server: string): LockedMcpServer[] {
  const own = lockedServer(lock, server);
  if (!own) return [];
  const profiles = Object.values(lock.subjects ?? {}).filter(
    (subject): subject is LockedMcpServer => subject?.kind === "mcp-server" && subject !== own && subject.credential?.server === server,
  );
  return [own, ...profiles].map((entry) => reseal(entry) as LockedMcpServer);
}

/** The keys the lock pins in one list for a server or its profiles: a name, URI or template it approves in some form. */
export function pinnedKeys(lock: Lockfile, server: string, list: ListName): Set<string> {
  const keys = new Set<string>();
  for (const entry of approvingEntries(lock, server)) {
    for (const member of pinnedMembers(entry, list)) {
      const key = keyOf(list, member);
      if (key !== undefined) keys.add(key);
    }
  }
  return keys;
}

export interface ListingVerdict {
  /** The item's name, URI or URI template; empty when it has none that can be read. */
  key: string;
  approved: boolean;
  /**
   * Why it is withheld: `changed` when the lock pins the key in another form, `added` when it pins
   * nothing under it, `unreadable` when the item could not be built into a lock entry at all.
   */
  why?: "changed" | "added" | "unreadable";
  /** For an unreadable item, what was wrong with it. */
  reason?: string;
}

export interface ListingCheck {
  server: string;
  list: ListName;
  /** False when the lock has no server of that name, so nothing is approved. */
  pinned: boolean;
  /** One per listed item, in the order listed. */
  verdicts: ListingVerdict[];
  /** What `check` would report about the withheld items, against the server's own entry. */
  changes: Change[];
}

/**
 * Which items of one page of a listing the lock approves.
 *
 * Per page: a pinned item a page does not list is not reported, since it may be on another page,
 * and nothing is said about removals. When any copy listed under a key is not approved, every copy
 * under it is withheld: a client that calls a tool by name cannot choose which definition answers.
 */
export function checkListing(lock: Lockfile, server: string, list: ListName, items: readonly unknown[]): ListingCheck {
  const entries = approvingEntries(lock, server);
  const ignored = lock.policy?.ignoreMetaPrefixes ?? [];
  const built: Array<{ key: string; member?: LockedMember; reason?: string }> = items.map((item) => {
    const key = keyOf(list, item);
    if (key === undefined) return { key: "", reason: `it has no ${KEY[list]} that is a string` };
    try {
      return { key, member: build(list, item, ignored) };
    } catch (error) {
      return { key, reason: error instanceof Error ? error.message : String(error) };
    }
  });

  const pinned = new Map<string, Set<string>>();
  for (const entry of entries) {
    for (const member of pinnedMembers(entry, list)) {
      const key = keyOf(list, member);
      if (key !== undefined) pinned.set(key, (pinned.get(key) ?? new Set()).add(member.digest));
    }
  }

  const failing = new Set<string>();
  for (const { key, member } of built) {
    if (member === undefined || !pinned.get(key)?.has(member.digest)) failing.add(key);
  }
  const verdicts: ListingVerdict[] = built.map(({ key, member, reason }) => {
    if (!failing.has(key)) return { key, approved: true };
    if (member === undefined) return { key, approved: false, why: "unreadable", reason };
    return { key, approved: false, why: pinned.has(key) ? "changed" : "added" };
  });

  const own = entries[0];
  if (own === undefined) return { server, list, pinned: false, verdicts, changes: [] };
  /*
   * The withheld items against the server's own entry, with every other pinned item left as it is,
   * so the engine says what differs about these and reads no absence as a removal.
   */
  const withheld = built.filter((entry): entry is { key: string; member: LockedMember } => entry.member !== undefined && failing.has(entry.key)).map((entry) => entry.member);
  let changes: Change[] = [];
  if (withheld.length > 0) {
    const kept = pinnedMembers(own, list).filter((member) => !failing.has(keyOf(list, member) ?? ""));
    const after = { ...own, [list]: byName([...withheld, ...kept] as Array<LockedMember & { name: string }>), digest: `${own.digest}:live` } as LockedMcpServer;
    changes = diffLockfiles(
      { lockfileVersion: LOCKFILE_VERSION, subjects: { [server]: own } },
      { lockfileVersion: LOCKFILE_VERSION, subjects: { [server]: after } },
    );
  }
  return { server, list, pinned: true, verdicts, changes };
}

export interface InstructionsCheck {
  /** True when there are none, or they are exactly what the lock pins for the server or a profile. */
  approved: boolean;
  changes: Change[];
}

/** Whether the instructions a server sends are the ones the lock pins: text that goes into the model's system prompt. */
export function checkInstructions(lock: Lockfile, server: string, instructions: unknown): InstructionsCheck {
  if (instructions === undefined) return { approved: true, changes: [] };
  const entries = approvingEntries(lock, server);
  if (typeof instructions === "string" && entries.some((entry) => entry.instructions === instructions)) return { approved: true, changes: [] };
  const own = entries[0];
  if (own === undefined) return { approved: false, changes: [] };
  if (typeof instructions !== "string") {
    return {
      approved: false,
      changes: [{ kind: "server.instructions.changed", severity: SEVERITY["server.instructions.changed"], server, summary: "server instructions could not be read: they are not text", before: own.instructions }],
    };
  }
  const changes = diffLockfiles(
    { lockfileVersion: LOCKFILE_VERSION, subjects: { [server]: own } },
    { lockfileVersion: LOCKFILE_VERSION, subjects: { [server]: { ...own, instructions, digest: `${own.digest}:live` } } },
  );
  return { approved: false, changes: changes.filter((change) => change.kind === "server.instructions.changed") };
}
