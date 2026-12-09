/**
 * What an MCP client's own allowlist can say about the servers and plugins a lock approves.
 *
 * The coding clients enforce MCP allowlists themselves when an administrator deploys one: Claude
 * Code and GitHub Copilot match a stdio server by its exact command and arguments and a remote
 * server by URL, Cursor by the command joined into one string, Codex by name plus command. None
 * of them can see a tool's definition, so a policy says which servers may start and nothing
 * about what they declare; that stays the job of `check`. What every format needs is the same:
 * each approved server, reduced to the command or URL a client compares, or a reason it cannot
 * be named exactly. This module produces that once, so each format is only a serializer.
 *
 * Plugins are allowed by the marketplace they come from: Claude Code, Copilot and Codex each keep
 * an allowlist of marketplace sources, and none of them an allowlist of plugins. A marketplace is
 * written as the repository declares it, so it matches what developers register, and it pins only
 * when the declared `ref` is a commit; anything else is reported as floating. The servers a plugin
 * brings are allowed like any server once both the server and its plugin are approved: Claude Code
 * and Copilot check every server a plugin adds against the managed allowlist, so leaving them out
 * would refuse every approved plugin's servers.
 */
import { REDACTED } from "../lock/credentials";
import { stableKey } from "../lock/canonical";
import type { JsonObject, LockedMarketplaceSource, LockedPluginOrigin, Lockfile, LockedTransport } from "../lock/types";
import { isPluginServerKey, mcpServers, PLUGIN_KEY_PREFIX, PLUGIN_SERVER_SEPARATOR, pluginOfServerKey, plugins as lockedPlugins } from "../lock/types";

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
  /** For a server a plugin brings: the plugin's key in the lock. */
  plugin?: string;
}

/** What a note or a floating report is about. */
export type PolicySubjectKind = "server" | "plugin-server" | "plugin";

/** Something left out of a policy, and what to change so it can be named. */
export interface PolicyNote {
  /** The server's or plugin's key in the lock. */
  subject: string;
  kind: PolicySubjectKind;
  reason: string;
  /** Present when only this client's format cannot express it. */
  client?: PolicyClient;
  /** It is still allowed through another of this client's files; the note says which. */
  partial?: true;
}

/**
 * A marketplace source as an allowlist entry names it. Claude Code and Copilot compare `repo` or
 * `url`, `ref` and `path` exactly, each present on both sides or absent on both; a `file` or
 * `directory` source by its absolute path.
 */
export type MarketplaceEntry =
  | { source: "github"; repo: string; ref?: string; path?: string }
  | { source: "git"; url: string; ref?: string; path?: string }
  | { source: "url"; url: string }
  | { source: "file" | "directory"; path: string };

/**
 * Which client reads a plugin, by its key: Codex's and Devin's readers write their own prefix into
 * the marketplace part (`plugin:linear@codex:openai-curated`, `plugin:x@devin:owner/repo`), and a
 * plugin from `.claude/settings.json` or `.github/copilot/settings.json` has none.
 */
export type PluginFormat = "claude" | "codex" | "devin";

/** A plugin a policy allows or refuses, by the marketplace it comes from. */
export interface PluginPolicyEntry {
  /** The plugin's key in the lock. */
  key: string;
  format: PluginFormat;
  /** The plugin as its client names it in settings: `name@marketplace`. */
  id: string;
  /** Absent for a refusal, which names the plugin and not where it comes from. */
  marketplace?: MarketplaceEntry;
}

/** An approved server or plugin whose content can change with nothing in the repository changing. */
export interface PolicyFloat {
  subject: string;
  kind: PolicySubjectKind;
  /** What it asks for, in words: `marketplace github acme/tools at main`. */
  asked: string;
  /** The exact form to pin it as, where one is known. */
  exact?: string;
}

export interface PolicyInput {
  /** Approved servers, a plugin's included, sorted by name. */
  allow: PolicyEntry[];
  /** Servers to refuse even if another source allows them. */
  deny: PolicyEntry[];
  /** Approved plugins whose marketplace an allowlist can name, sorted by key. */
  plugins: PluginPolicyEntry[];
  /** Plugins to refuse by name, sorted by key. */
  refusedPlugins: PluginPolicyEntry[];
  /** Approved servers and plugins no exact entry can be written for. */
  skipped: PolicyNote[];
  /** Approved plugins that are allowed, but whose marketplace or own source floats. */
  floating: PolicyFloat[];
}

/*
 * `$` followed by `{`, a letter or `_`: the start of `${VAR}` or `$VAR`. Deliberately a single
 * step, with no repetition, so it stays linear on any input. It also matches a literal `$` that
 * happens to precede a letter (`pa$word`), which only makes the check more conservative.
 */
const VARIABLE = /\$[{A-Za-z_]/;

/** A full commit id: the only `ref` that pins. */
const COMMIT = /^[0-9a-f]{40}$/;

/** An exact npm version, with no range, tag or wildcard. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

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
   * something different on every machine, so it is left out rather than written and trusted. This
   * is also what leaves out a plugin's server that names `${CLAUDE_PLUGIN_ROOT}` or
   * `${user_config.KEY}`: the first is a different directory on every machine.
   */
  if (parts.some((part) => VARIABLE.test(part))) {
    return "its command or address uses a variable, which clients expand before matching; write the value itself, or move it to env";
  }
  return undefined;
}

/** The placeholders a client fills with a plugin's own folders, in Claude Code's, Copilot's, Codex's and Devin's spellings. */
const PLUGIN_FOLDER = /\$\{(?:CLAUDE_|COPILOT_|CURSOR_)?PLUGIN_(?:ROOT|DATA)\}/;

/** Why a server whose tools were measured in a sandbox is left out: what it runs is a file of its plugin. */
const IN_PLUGIN_SERVER =
  "it runs a file inside its plugin, whose folder differs on every machine, so no allowlist entry can name it; its tools were measured in a sandbox, and its code is pinned by the plugin's files";

/**
 * Why a server a plugin brings cannot be named, in its own terms: the plugin, not the person reading
 * the note, writes its command, so "write the value itself" is no advice for one.
 */
function pluginServerProblem(transport: LockedTransport): string | undefined {
  const parts = transport.type === "stdio" ? [transport.command, ...(transport.args ?? [])] : [transport.url];
  if (parts.some((part) => PLUGIN_FOLDER.test(part))) {
    return "it runs a file inside its plugin, whose folder differs on every machine, so no allowlist entry can name it and a client that checks plugin servers refuses it; its code is pinned by the plugin's files";
  }
  if (parts.some((part) => part.includes("${user_config."))) {
    return "it uses a setting each user fills in when installing the plugin (`${user_config.KEY}`), so the value a client compares differs from machine to machine";
  }
  return undefined;
}

function entryOf(name: string, transport: LockedTransport): PolicyEntry {
  const plugin = pluginOfServerKey(name);
  const base: PolicyEntry = transport.type === "stdio" ? { name, command: [transport.command, ...(transport.args ?? [])] } : { name, url: transport.url };
  return plugin === undefined ? base : { ...base, plugin };
}

const compare = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

/** A server as a policy source sees it: the name it goes by, and how it is reached when that is known. */
export interface PolicySource {
  name: string;
  transport: LockedTransport | undefined;
  /**
   * A server whose code is in its plugin, its tools measured in a sandbox. Its command runs a file
   * of the plugin by a path the plugin chose, which no entry can name for every machine.
   */
  inPlugin?: true;
}

/**
 * A plugin as a policy source sees it: its key, the marketplace it is listed in, and where its own
 * files come from. `origin` is the lock's resolved origin for a pinned plugin, or the marketplace
 * entry's source as written for one the lock agreed to leave unpinned.
 */
export interface PluginPolicySource {
  key: string;
  marketplace: LockedMarketplaceSource | undefined;
  origin?: Partial<LockedPluginOrigin> | JsonObject;
}

/** The plugins on each side of a policy. A refusal needs only the key. */
export interface PluginPolicySources {
  approved?: PluginPolicySource[];
  refused?: Array<Pick<PluginPolicySource, "key">>;
}

/** `claude`, `codex` or `devin` for a plugin's key, by the prefix its reader writes; nothing for a key that is not a plugin's. */
export function pluginFormat(key: string): PluginFormat | undefined {
  if (!key.startsWith(PLUGIN_KEY_PREFIX) || key.includes(PLUGIN_SERVER_SEPARATOR)) return undefined;
  // Devin's identity can hold `@` (`git@host:owner/repo`), so its prefix is found first.
  if (key.includes("@devin:")) return "devin";
  const at = key.lastIndexOf("@");
  if (at <= PLUGIN_KEY_PREFIX.length) return undefined;
  return key.slice(at + 1).startsWith("codex:") ? "codex" : "claude";
}

/** The plugin as its client names it in settings: `name@marketplace`, without Codex's reader prefix. */
export function pluginId(key: string): string {
  const bare = key.slice(PLUGIN_KEY_PREFIX.length);
  return pluginFormat(key) === "codex" ? bare.replace(/@codex:([^@]*)$/, "@$1") : bare;
}

/** A plugin's server's own name, from its key: `<plugin key> › <server>[ (client)]`. */
export function pluginServerName(key: string): string | undefined {
  if (!isPluginServerKey(key)) return undefined;
  const rest = key.slice(key.indexOf(PLUGIN_SERVER_SEPARATOR) + PLUGIN_SERVER_SEPARATOR.length);
  // A server's name is printable ASCII with no space, so ` (` starts the client suffix.
  const suffix = rest.indexOf(" (");
  return suffix === -1 ? rest : rest.slice(0, suffix);
}

/** The allowlist entry for a marketplace source, or why none can be written. */
export function marketplaceEntry(source: LockedMarketplaceSource | undefined): MarketplaceEntry | { reason: string } {
  if (source === undefined) return { reason: "it was approved without a record of the marketplace it comes from" };
  const values = [source.repo, source.url, source.ref, source.path].filter((value): value is string => value !== undefined);
  if (values.some(hasControl)) return { reason: "its marketplace source contains a control character, which no client can match" };
  const at = { ...(source.ref !== undefined ? { ref: source.ref } : {}), ...(source.path !== undefined ? { path: source.path } : {}) };
  switch (source.source) {
    case "github":
      if (source.repo === undefined) return { reason: "its github marketplace names no repository" };
      // Claude Code reads `owner/*` as every repository under the owner.
      if (source.repo.includes("*")) return { reason: "its marketplace repository contains `*`, which Claude Code reads as a wildcard" };
      return { source: "github", repo: source.repo, ...at };
    case "git":
      if (source.url === undefined) return { reason: "its git marketplace names no address" };
      return { source: "git", url: source.url, ...at };
    case "url":
      if (source.url === undefined) return { reason: "its url marketplace names no address" };
      return { source: "url", url: source.url };
    case "file":
    case "directory":
      /*
       * An allowlist names a local marketplace by its absolute path. One in the repository is at a
       * different path in every checkout, and one written with `~` in every home directory.
       */
      if (source.path === undefined || !/^(?:\/|[A-Za-z]:[\\/])/.test(source.path)) {
        return {
          reason:
            "its marketplace is a folder in the repository, which an allowlist can name only by an absolute path, and a checkout's path differs on every machine; add a pathPattern for where your checkouts live",
        };
      }
      return { source: source.source, path: source.path };
    case "settings":
      return { reason: "its marketplace is declared inline in the settings, which no allowlist entry can name" };
  }
}

const isOrigin = (origin: PluginPolicySource["origin"]): origin is Partial<LockedPluginOrigin> => origin !== undefined && typeof (origin as { type?: unknown }).type === "string";

/** What floats in an allowed plugin: its marketplace when its `ref` is not a commit, and its own source when that is not pinned. */
function floatsOf(key: string, source: LockedMarketplaceSource, origin: PluginPolicySource["origin"]): PolicyFloat[] {
  const floats: PolicyFloat[] = [];
  if (source.source === "github" || source.source === "git") {
    const where = source.source === "github" ? `github ${source.repo ?? "?"}` : (source.url ?? "?");
    if (source.ref === undefined || !COMMIT.test(source.ref)) {
      floats.push({ subject: key, kind: "plugin", asked: `marketplace ${where} ${source.ref === undefined ? "on its default branch" : `at ${source.ref}`}` });
    }
  } else if (source.source === "url") {
    floats.push({ subject: key, kind: "plugin", asked: `marketplace ${source.url ?? "?"}, a file fetched from a URL with no commit to pin` });
  }
  if (isOrigin(origin)) {
    const requested = origin.requested;
    switch (origin.type) {
      case "github":
      case "url":
      case "git-subdir":
        if (requested === undefined || !COMMIT.test(requested)) {
          const where = origin.type === "github" ? `github ${origin.repo ?? "?"}` : `${origin.url ?? "?"}${origin.path !== undefined ? ` › ${origin.path}` : ""}`;
          floats.push({ subject: key, kind: "plugin", asked: `its files from ${where} ${requested === undefined ? "on the default branch" : `at ${requested}`}`, ...(origin.commit !== undefined ? { exact: `sha ${origin.commit}` } : {}) });
        }
        break;
      case "npm":
        if (origin.package !== undefined && (requested === undefined || !EXACT_VERSION.test(requested))) {
          floats.push({ subject: key, kind: "plugin", asked: `its files from npm ${origin.package}${requested === undefined ? "" : `@${requested}`}`, ...(origin.version !== undefined ? { exact: `version ${origin.version}` } : {}) });
        }
        break;
      default:
        // `relative` moves with the marketplace, said above; an archive's pin is in its marketplace entry, which the lock hashes.
        break;
    }
  }
  return floats;
}

/** Why an approved plugin cannot be allowed by any format this export writes, or nothing when it can. */
function pluginProblem(source: PluginPolicySource, format: PluginFormat): string | undefined {
  /*
   * Devin's documentation, read on 9 December 2026: a manifest that cannot be fetched is not
   * enforced for that session; whether its MCP allowlist covers a plugin's servers, and what a `sha`
   * in an `optionalPlugins` entry allows, are not stated; and its pages disagree on whether
   * `.devin/config.json` may hold plugin lists. See docs/policy-formats.md.
   */
  if (format === "devin") {
    return "Devin's plugin policy is a manifest kept in Devin's web app, not a file this export can write, and Devin documents that a manifest it cannot fetch is not enforced for that session; Devin's plugins are not covered by any file here";
  }
  const origin = source.origin;
  if (origin !== undefined && !isOrigin(origin) && (origin as { source?: unknown }).source === "command") {
    return "its marketplace entry has a `command` source, which runs again every session and cannot be pinned; Claude Code's `disableCommandPluginSources`, which this policy sets, refuses it";
  }
  return undefined;
}

/**
 * Policy entries from any list of approved and refused servers and plugins.
 *
 * A lock holds one definition per name. The control plane can hold several: two projects that
 * call different commands `github`, or one server pinned in two forms. Each is its own entry here,
 * and a format that allows only one definition per name (Codex) says which it kept.
 *
 * A server a plugin brings (its name is `<plugin key> › <server>`) is allowed only when its plugin
 * is allowed too, so both the CLI, whose lock pins both, and the control plane, which rules on each,
 * build the same entries from the same state.
 */
export function policyInput(approved: PolicySource[], refused: PolicySource[] = [], pluginSources: PluginPolicySources = {}): PolicyInput {
  const skipped: PolicyNote[] = [];
  const floating: PolicyFloat[] = [];

  const plugins: PluginPolicyEntry[] = [];
  for (const source of pluginSources.approved ?? []) {
    const format = pluginFormat(source.key);
    if (format === undefined) {
      skipped.push({ subject: source.key, kind: "plugin", reason: "its key is not a plugin's" });
      continue;
    }
    const problem = pluginProblem(source, format);
    if (problem !== undefined) {
      skipped.push({ subject: source.key, kind: "plugin", reason: problem });
      continue;
    }
    const marketplace = marketplaceEntry(source.marketplace);
    if ("reason" in marketplace) {
      skipped.push({ subject: source.key, kind: "plugin", reason: marketplace.reason });
      continue;
    }
    plugins.push({ key: source.key, format, id: pluginId(source.key), marketplace });
    floating.push(...floatsOf(source.key, source.marketplace!, source.origin));
  }
  const allowedPlugins = new Set(plugins.map((plugin) => plugin.key));
  const skippedPlugins = new Set(skipped.map((note) => note.subject));

  const allow: PolicyEntry[] = [];
  for (const { name, transport, inPlugin } of approved) {
    const plugin = pluginOfServerKey(name);
    const kind: PolicySubjectKind = plugin === undefined ? "server" : "plugin-server";
    if (plugin !== undefined && !allowedPlugins.has(plugin)) {
      const reason = skippedPlugins.has(plugin) ? `its plugin ${plugin} is left out of every policy` : `its plugin ${plugin} is not approved, and a plugin's server is allowed only with its plugin`;
      skipped.push({ subject: name, kind, reason });
      continue;
    }
    if (transport === undefined) {
      skipped.push({ subject: name, kind, reason: "it was approved without a record of how it is reached" });
      continue;
    }
    const reason = (plugin === undefined ? undefined : inPlugin === true ? IN_PLUGIN_SERVER : pluginServerProblem(transport)) ?? unnameable(transport);
    if (reason !== undefined) skipped.push({ subject: name, kind, reason });
    else allow.push(entryOf(name, transport));
  }
  // A refusal that cannot be written exactly is dropped: the allowlist already refuses anything not on it.
  const deny = refused.flatMap(({ name, transport }) => (transport !== undefined && unnameable(transport) === undefined ? [entryOf(name, transport)] : []));

  const refusedPlugins: PluginPolicyEntry[] = [];
  for (const { key } of pluginSources.refused ?? []) {
    const format = pluginFormat(key);
    if (format !== undefined) refusedPlugins.push({ key, format, id: pluginId(key) });
  }

  const sortEntries = (entries: PolicyEntry[]) => entries.sort((a, b) => compare(a.name, b.name) || compare(matchKey(a), matchKey(b)));
  const byKey = (entries: PluginPolicyEntry[]) => entries.sort((a, b) => compare(a.key, b.key) || compare(stableKey(a.marketplace ?? null), stableKey(b.marketplace ?? null)));
  return {
    allow: sortEntries(allow),
    deny: sortEntries(deny),
    plugins: byKey(plugins),
    refusedPlugins: byKey(refusedPlugins),
    skipped: skipped.sort((a, b) => compare(a.subject, b.subject) || compare(a.reason, b.reason)),
    floating: floating.sort((a, b) => compare(a.subject, b.subject) || compare(a.asked, b.asked)),
  };
}

/**
 * Every server and plugin a lock approves, as policy entries.
 *
 * Approved servers are the pinned ones, a plugin's included, and those the lock agreed to leave
 * unaudited with a known transport (accepting one in `review` is an approval to run it). Approved
 * plugins are the pinned ones and those the lock agreed to leave unpinned, by the marketplace each
 * comes from. An agreement without a transport or a marketplace names nothing a client could match,
 * so it is skipped too.
 */
export function policyInputFromLock(lock: Lockfile, deny: Array<{ name: string; transport: LockedTransport }> = []): PolicyInput {
  const approved: PolicySource[] = [
    // A credential profile is the same server read with another credential; its configured entry already names it.
    ...mcpServers(lock)
      .filter(([, subject]) => subject.credential === undefined)
      .map(([name, subject]) => ({ name, transport: subject.transport, ...(subject.sandbox !== undefined ? { inPlugin: true as const } : {}) })),
    // A plugin's agreement is about the plugin, and is read below; a plugin server's key is not a plugin's.
    ...Object.entries(lock.unaudited ?? {})
      .filter(([name, agreed]) => agreed.plugin === undefined && pluginFormat(name) === undefined)
      .map(([name, agreed]) => ({ name, transport: agreed.transport })),
  ];
  const plugins: PluginPolicySource[] = [
    ...lockedPlugins(lock).map(([key, plugin]) => ({ key, marketplace: plugin.marketplace.source, origin: plugin.origin })),
    ...Object.entries(lock.unaudited ?? {})
      .filter(([key, agreed]) => agreed.plugin !== undefined && pluginFormat(key) !== undefined)
      .map(([key, agreed]) => ({ key, marketplace: agreed.plugin!.marketplace, ...(agreed.plugin!.origin !== undefined ? { origin: agreed.plugin!.origin } : {}) })),
  ];
  const input = policyInput(approved, deny, { approved: plugins });
  return {
    ...input,
    skipped: input.skipped.map((note) =>
      note.reason === "it was approved without a record of how it is reached" ? { ...note, reason: "the lock agreed to leave it unaudited without recording how it is reached" } : note,
    ),
  };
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

/** The server entries a format writes for a family of plugins: configured servers, plus the servers of plugins that family reads. */
export function entriesFor(entries: PolicyEntry[], family: PluginFormat | undefined): PolicyEntry[] {
  return entries.filter((entry) => entry.plugin === undefined || (family !== undefined && pluginFormat(entry.plugin) === family));
}
