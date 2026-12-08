/**
 * What an MCP client's own allowlist can say about the servers a lock approves.
 *
 * The coding clients enforce MCP allowlists themselves when an administrator deploys one: Claude
 * Code and GitHub Copilot match a stdio server by its exact command and arguments and a remote
 * server by URL, Cursor by the command joined into one string, Codex by name plus command. None
 * of them can see a tool's definition, so a policy says which servers may start and nothing
 * about what they declare; that stays the job of `check`. What every format needs is the same:
 * each approved server, reduced to the command or URL a client compares, or a reason it cannot
 * be named exactly. This module produces that once, so each format is only a serializer.
 */
import { REDACTED } from "../lock/credentials";
import { stableKey } from "../lock/canonical";
import type { Lockfile, LockedTransport } from "../lock/types";
import { isPluginServerKey, mcpServers } from "../lock/types";

export const POLICY_CLIENTS = ["claude-code", "copilot", "cursor", "codex"] as const;
export type PolicyClient = (typeof POLICY_CLIENTS)[number];

/** One server a policy names: by the command a client starts, or by the URL it reaches. */
export interface PolicyEntry {
  /** The server's name in the lock. Codex matches on it as well as on what runs; the others do not. */
  name: string;
  /** Command first, then every argument, exactly as written. Stdio only. */
  command?: string[];
  /** Remote only, as the lock holds it (query string already removed). */
  url?: string;
}

/** A server left out of a policy, and what to change so it can be named. */
export interface PolicyNote {
  server: string;
  reason: string;
  /** Present when only this client's format cannot express the server. */
  client?: PolicyClient;
  /** The server is still allowed through another of this client's files; the note says which. */
  partial?: true;
}

export interface PolicyInput {
  /** Approved servers, sorted by name. */
  allow: PolicyEntry[];
  /** Servers to refuse even if another source allows them. */
  deny: PolicyEntry[];
  /** Approved servers no exact entry can be written for. */
  skipped: PolicyNote[];
}

/*
 * `$` followed by `{`, a letter or `_`: the start of `${VAR}` or `$VAR`. Deliberately a single
 * step, with no repetition, so it stays linear on any input. It also matches a literal `$` that
 * happens to precede a letter (`pa$word`), which only makes the check more conservative.
 */
const VARIABLE = /\$[{A-Za-z_]/;

/** A control character, or a line or paragraph separator: never part of a real command or address. */
function hasControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

/** Why this transport cannot be named exactly in a client's allowlist, or nothing when it can. */
function unnameable(transport: LockedTransport): string | undefined {
  const parts = transport.type === "stdio" ? [transport.command, ...(transport.args ?? [])] : [transport.url];
  if (transport.type === "stdio" && transport.command.trim() === "") return "it has no command to name";
  /*
   * Cursor's dashboard list is one entry per line, so a line break in a command or URL is a second
   * entry of the lock's choosing. No real command or address holds one, so none is written anywhere.
   */
  if (parts.some(hasControl)) {
    return "its command or address contains a line break or other control character, which no client can match and a line-based list would read as another entry";
  }
  /*
   * The lock holds `REDACTED` where the config wrote a credential, so the command the client
   * compares is not the one in the lock. Writing the placeholder into a policy would refuse the
   * real server; writing a wildcard in its place would allow any value there.
   */
  if (parts.some((part) => part.includes(REDACTED))) {
    return "a credential in its command or address was left out of the lock, so the exact value a client compares is unknown; pass the credential through env instead, which no client compares";
  }
  /*
   * Claude Code expands `${VAR}` on both sides before comparing, from different environments, and
   * Copilot refuses any server whose command still holds one. An entry with a variable in it means
   * something different on every machine, so it is left out rather than written and trusted.
   */
  if (parts.some((part) => VARIABLE.test(part))) {
    return "its command or address uses a variable, which clients expand before matching; write the value itself, or move it to env";
  }
  return undefined;
}

function entryOf(name: string, transport: LockedTransport): PolicyEntry {
  return transport.type === "stdio" ? { name, command: [transport.command, ...(transport.args ?? [])] } : { name, url: transport.url };
}

const byName = (a: { name: string } | { server: string }, b: { name: string } | { server: string }): number => {
  const x = "name" in a ? a.name : a.server;
  const y = "name" in b ? b.name : b.server;
  return x < y ? -1 : x > y ? 1 : 0;
};

/** A server as a policy source sees it: the name it goes by, and how it is reached when that is known. */
export interface PolicySource {
  name: string;
  transport: LockedTransport | undefined;
}

/**
 * Policy entries from any list of approved and refused servers.
 *
 * A lock holds one definition per name. The control plane can hold several: two projects that
 * call different commands `github`, or one server pinned in two forms. Each is its own entry here,
 * and a format that allows only one definition per name (Codex) says which it kept.
 */
export function policyInput(approved: PolicySource[], refused: PolicySource[] = []): PolicyInput {
  const allow: PolicyEntry[] = [];
  const skipped: PolicyNote[] = [];
  for (const { name, transport } of approved) {
    if (transport === undefined) {
      skipped.push({ server: name, reason: "it was approved without a record of how it is reached" });
      continue;
    }
    const reason = unnameable(transport);
    if (reason !== undefined) skipped.push({ server: name, reason });
    else allow.push(entryOf(name, transport));
  }
  // A refusal that cannot be written exactly is dropped: the allowlist already refuses anything not on it.
  const deny = refused.flatMap(({ name, transport }) => (transport !== undefined && unnameable(transport) === undefined ? [entryOf(name, transport)] : []));
  const sortEntries = (entries: PolicyEntry[]) => entries.sort((a, b) => byName(a, b) || (matchKey(a) < matchKey(b) ? -1 : matchKey(a) > matchKey(b) ? 1 : 0));
  return { allow: sortEntries(allow), deny: sortEntries(deny), skipped: skipped.sort(byName) };
}

/**
 * Every server a lock approves, as policy entries: the pinned servers, and those the lock agreed
 * to leave unaudited with a known transport (accepting one in `review` is an approval to run it).
 * An agreement without a transport names nothing a client could match, so it is skipped too.
 */
export function policyInputFromLock(lock: Lockfile, deny: Array<{ name: string; transport: LockedTransport }> = []): PolicyInput {
  const approved: PolicySource[] = [
    // A credential profile is the same server read with another credential; its configured entry already names it.
    // MCP servers only: a plugin is not started from a client's MCP config, so no MCP allowlist can name it.
    // Nor the servers a plugin brings: see `pluginServersLeftOut`.
    ...mcpServers(lock)
      .filter(([, subject]) => subject.credential === undefined && subject.source?.plugin === undefined)
      .map(([name, subject]) => ({ name, transport: subject.transport })),
    ...Object.entries(lock.unaudited ?? {})
      .filter(([name, agreed]) => agreed.plugin === undefined && !isPluginServerKey(name))
      .map(([name, agreed]) => ({ name, transport: agreed.transport })),
  ];
  const input = policyInput(approved, deny);
  return {
    ...input,
    skipped: input.skipped.map((note) =>
      note.reason === "it was approved without a record of how it is reached" ? { ...note, reason: "the lock agreed to leave it unaudited without recording how it is reached" } : note,
    ),
  };
}

/**
 * The servers a plugin brings that the lock pins or agrees to leave unaudited, which no policy names.
 *
 * Approving a plugin is not yet the same as approving its servers in a client's allowlist: written
 * there, a plugin's server would be allowed whether or not the plugin is, and a client matches it
 * by command or URL alone, with nothing to say which plugin it came with. Linking the two is a
 * later phase, as it is in the control plane. `policy export` says which it left out.
 */
export function pluginServersLeftOut(lock: Lockfile): string[] {
  const names = new Set<string>([
    ...mcpServers(lock)
      .filter(([, subject]) => subject.source?.plugin !== undefined)
      .map(([name]) => name),
    ...Object.keys(lock.unaudited ?? {}).filter((name) => isPluginServerKey(name)),
  ]);
  return [...names].sort();
}

/** What a client compares for an entry, as a key: two servers started the same way are one entry. */
export function matchKey(entry: PolicyEntry): string {
  return entry.command !== undefined ? stableKey({ command: entry.command }) : stableKey({ url: entry.url });
}

/** Entries with the same command or URL, once each, keeping the first name. */
export function distinctEntries(entries: PolicyEntry[]): PolicyEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = matchKey(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
