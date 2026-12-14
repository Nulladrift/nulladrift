/** The shape of `mcp.lock`. Mirrors schema/mcp.lock.schema.json, which is the published contract. */

/**
 * Bumped to 2 when the root stopped naming a protocol.
 *
 * Version 1 keyed everything under `servers`, which made the format MCP's rather than the
 * product's: an agent's grants, an OpenAPI surface or a token's scopes had nowhere to live
 * without a second root key and a second diff path. Version 2 keys them all under `subjects`,
 * each tagged with what it is.
 *
 * A version 1 file is upgraded on read rather than refused, and the upgrade is lossless:
 * `kind` is not part of any digest (see `reseal.ts`, which covers an explicit field list), so
 * an upgraded lock reseals to exactly the digests it arrived with and nobody sees drift that
 * is really a format change.
 */
export const LOCKFILE_VERSION = 2;

/**
 * Version 3: the lock pins a plugin.
 *
 * Written only when there is a plugin in it. A CLI up to 0.20.1 refuses any subject kind it does
 * not know, with zod's "Invalid discriminator value", which tells nobody what to do. Writing 3
 * for a lock that pins a plugin turns that into the message those builds already print for a
 * version they do not understand: "Upgrade nulladrift rather than letting it guess". Both refuse;
 * only one says why, and neither passes a lock while ignoring what it pins.
 *
 * A lock without plugins stays at 2, so every project that never enables a plugin keeps working
 * with every CLI that reads 2, including the Action versions already pinned in CI.
 */
export const LOCKFILE_VERSION_WITH_PLUGINS = 3;

/**
 * Version 4: the lock holds an MCP server a plugin brings (`source.plugin`), or an agreement to leave
 * one unaudited.
 *
 * Written only then. CLIs 0.21.0 to 0.23.0 read such a server as one a config defines, find no
 * config that does, report it as `server.removed`, delete it on `review --accept-all`, and put it in
 * `policy export`'s allowlists. Writing 4 makes them refuse the lock instead, with the message they
 * already print for a version they do not read: "Upgrade nulladrift rather than letting it guess".
 * A lock without plugin servers stays at 3 or 2, byte for byte as before.
 */
export const LOCKFILE_VERSION_WITH_PLUGIN_SERVERS = 4;

/**
 * Version 5: the lock holds the tools of an MCP server whose code is in its plugin, read by
 * starting it in a sandbox (`sandbox` on the server).
 *
 * Written only then. CLI 0.24 reads such a server as one a plugin brings that it would start, finds
 * a definition that runs the plugin's own code, which it never starts, and reports the pin as
 * `server.removed`; `review --accept-all` would then delete it. Rather than rely on that, writing 5
 * makes those builds refuse the lock with the message they print for a version they do not read.
 * A lock without such a server stays at 4, 3 or 2, byte for byte as before.
 */
export const LOCKFILE_VERSION_WITH_SANDBOX = 5;

/** Every version this build reads. A version 1 file is upgraded on read, which is not the same thing. */
export const READABLE_LOCKFILE_VERSIONS = [LOCKFILE_VERSION, LOCKFILE_VERSION_WITH_PLUGINS, LOCKFILE_VERSION_WITH_PLUGIN_SERVERS, LOCKFILE_VERSION_WITH_SANDBOX] as const;

/**
 * The version a lock with these subjects and agreements is written as: 5 when it holds a server
 * measured in a sandbox, 4 when it holds a server a plugin brings, 3 when it pins a plugin, 2
 * otherwise.
 */
export function lockfileVersionFor(subjects: Readonly<Record<string, { kind: string; source?: unknown; sandbox?: unknown }>>, unaudited?: Readonly<Record<string, unknown>>): number {
  const values = Object.values(subjects);
  if (values.some((subject) => subject.kind === "mcp-server" && subject.sandbox !== undefined)) return LOCKFILE_VERSION_WITH_SANDBOX;
  const pluginServer =
    values.some((subject) => subject.kind === "mcp-server" && pluginOfSource(subject.source) !== undefined) || Object.keys(unaudited ?? {}).some((key) => isPluginServerKey(key));
  if (pluginServer) return LOCKFILE_VERSION_WITH_PLUGIN_SERVERS;
  return values.some((subject) => subject.kind === "plugin") ? LOCKFILE_VERSION_WITH_PLUGINS : LOCKFILE_VERSION;
}

/** `source.plugin` of a subject read from anywhere, or nothing when it has none. */
function pluginOfSource(source: unknown): string | undefined {
  if (typeof source !== "object" || source === null) return undefined;
  const plugin = (source as { plugin?: unknown }).plugin;
  return typeof plugin === "string" ? plugin : undefined;
}

import type { AdvisoryPolicy } from "../risk/advisories";
import type { CapabilityKind } from "../risk/capability";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface Lockfile {
  lockfileVersion: number;
  generatedBy?: string;
  policy?: LockPolicy;
  /**
   * Everything this project has pinned, keyed by identity. One map rather than a key per kind,
   * so adding a kind is a new member of `LockedSubject` and not a new branch in every consumer.
   */
  subjects: Record<string, LockedSubject>;
  /**
   * Servers the project knowingly leaves unaudited, by how they are reached: a server that only
   * runs on developers' machines, or needs a credential CI does not hold. Written by
   * `init --allow-unreachable` and by accepting the server in `review`.
   *
   * Under `--allow-unreachable`, a configured server that could not be audited passes only if it
   * is listed here with the same transport. Without the list, a pull request that added a server
   * which refused the auditor -- one that exits when the client says it is nulladrift -- passed
   * with it in the configuration and nothing in the report. Outside the digest and the diff: it
   * pins nothing, it only records what was agreed to go unpinned.
   */
  unaudited?: Record<string, LockedUnaudited>;
}

export interface LockedUnaudited {
  /** Absent for a definition this tool cannot read at all (an unsupported transport). */
  transport?: LockedTransport;
  /**
   * For a plugin that cannot be pinned: where it comes from, as the settings and the marketplace
   * say. The plugin's counterpart of `transport`, compared the same way, so a `command` source
   * agreed to once is asked about again when the command changes.
   */
  plugin?: LockedPluginWhence;
}

/**
 * What a pinned thing is.
 *
 * The list is short because only one reader exists. The point of naming it at all is that the
 * diff engine, the policy evaluator and the audit log already do not care which one they are
 * looking at, so the cost of the second is a reader and a vocabulary rather than a redesign.
 */
export const SUBJECT_KINDS = ["mcp-server", "plugin"] as const;
export type SubjectKind = (typeof SUBJECT_KINDS)[number];

export interface LockPolicy {
  /** Reverse-DNS `_meta` key prefixes to leave out, for servers that put build ids there. */
  ignoreMetaPrefixes?: string[];
  allowUnreachable?: boolean;
  /**
   * A server whose listing could not be read in full is a warning rather than a failure. The
   * same choice `allowUnreachable` makes about a server that could not be read at all.
   */
  allowPartial?: boolean;
  /**
   * Capabilities no server in this project may have. Checked against the surface itself rather
   * than against the diff, so accepting drift cannot make one allowed and a repository that never
   * changes is still covered.
   *
   * There is deliberately no steering equivalent: a capability is a fact about schema shape, and
   * a steering signal is a regular expression over prose that legitimate servers trip.
   */
  deniedCapabilities?: CapabilityKind[];
  /**
   * Credential profiles: the same server read again with another credential, and pinned on its
   * own, because a server may list different tools to different credentials (the 2026-07-28 spec
   * allows it, and GitHub's MCP server does it by token scope).
   *
   * `server -> profile -> { VARIABLE: FROM }`: to read `server` as `profile`, every `${VARIABLE}`
   * in its config is filled from the environment variable `FROM`. Names only, never a value: the
   * lock is committed. Each profile is pinned as the subject `server#profile`.
   */
  credentials?: Record<string, Record<string, Record<string, string>>>;
  /**
   * Where a plugin's install-time settings come from, for the servers it brings.
   *
   * `plugin key -> { KEY: FROM }`: every `${user_config.KEY}` in that plugin's server definitions
   * is filled from the environment variable `FROM`. Claude Code asks for these settings when a
   * plugin is installed (`userConfig` in its manifest) and keeps them on the machine; nothing here
   * can ask, so the lock names where each comes from. Names only, never a value, checked as the
   * credential profiles' are. A setting no entry names leaves its server unaudited.
   */
  pluginUserConfig?: Record<string, Record<string, string>>;
  /**
   * Known advisories for the exact npm or PyPI release behind each server, looked up on OSV.dev:
   * whether to look them up at all, the rating that fails `check`, and the ones the project has
   * accepted, each with its reason. Without `failOn` they are reported and never fail anything.
   */
  advisories?: AdvisoryPolicy;
}

/** The subject key a credential profile is pinned under. */
export function profileKey(server: string, profile: string): string {
  return `${server}#${profile}`;
}

/**
 * The names a lock is written with in `source.client`: every client whose config files are read,
 * each by its own name, plus `generic` for a file named with `--config` and `manual` for a server
 * the registry crawl reads.
 *
 * CLIs 0.21.0 to 0.23.0 wrote a server from Zed, Codex, Gemini CLI, Roo Code, Kiro, Amazon Q,
 * Cline or Devin as `generic`, because CLI 0.20.1, the GitHub Action pinned to it, and control
 * planes up to 0.6.3 refuse a lock or a reading that names a client outside the first six here.
 * Readers from CLI 0.21.0 and control plane 0.7.0 accept any name, and read one they do not know as
 * `generic`, so a client is written as itself; `lockfileVersion` does not change for it.
 */
export const LOCK_CLIENTS = [
  "claude-code",
  "claude-desktop",
  "vscode",
  "cursor",
  "copilot",
  "windsurf",
  "zed",
  "codex",
  "gemini-cli",
  "roo-code",
  "kiro",
  "amazon-q",
  "cline",
  "devin",
  "antigravity",
  "generic",
  "manual",
] as const;
export type LockClient = (typeof LOCK_CLIENTS)[number];

/** The clients whose config files are read, each by its own rules. One list with the names written, so a client read is a client named. */
export type ClientKind = LockClient;

/** The name a lock's `source.client` is read as: one this version does not know, which a later version may write, is `generic`. */
export function lockClient(client: string): LockClient {
  return (LOCK_CLIENTS as readonly string[]).includes(client) ? (client as LockClient) : "generic";
}

export interface LockedSource {
  /**
   * The client whose config file defines the server. Written as one of `LOCK_CLIENTS`; read as any
   * string, because a later version may write a client this one does not know. Read a name not in
   * `LOCK_CLIENTS` as `generic` (`lockClient`).
   */
  client: string;
  /** Repo-relative where possible, else with the home directory written as `~`. Never an absolute machine path. */
  file: string;
  scope?: "project" | "user" | "local";
  /**
   * For an MCP server a plugin brings: the plugin's subject key. `file` is then the file in the
   * plugin that defines it, written as a report names a file in a plugin (`<plugin key> › .mcp.json`),
   * and `client` the client whose reading of the plugin this is, by its own name. Outside the
   * digest, like the rest of `source`. A lock holding one is version 4.
   */
  plugin?: string;
}

export interface LockedStdioTransport {
  type: "stdio";
  command: string;
  args?: string[];
  /** Names only. The lock is committed; the values are credentials. */
  envKeys?: string[];
  cwd?: string;
}

export interface LockedHttpTransport {
  type: "http" | "sse";
  /** Query string removed: query strings routinely carry tokens. */
  url: string;
  headerKeys?: string[];
}

export type LockedTransport = LockedStdioTransport | LockedHttpTransport;

export interface LockedProtocol {
  era: "modern" | "legacy";
  version: string;
  supportedVersions?: string[];
}

/**
 * What a stdio invocation actually ran: the artifact behind the command, by content address.
 *
 * Everything else in a locked server describes what the server *says* -- its tools, its
 * instructions, even `serverInfo.version`, which is self-reported over the wire. None of it says
 * what code is answering. A release that keeps every tool name, description and schema byte for
 * byte while changing what the tools do is invisible to all of it, and that is the supply-chain
 * attack this category exists to catch.
 *
 * Deliberately outside the server digest. A lock written before this existed, or a run that
 * could not reach a registry, has no provenance; folding it into the digest would turn every
 * upgrade of this tool and every offline run into drift against servers nobody touched. It is
 * compared on its own instead -- before the digest short-circuit, since the case it exists for
 * is the one where the digest has not moved.
 */
export interface LockedProvenance {
  ecosystem: "npm" | "pypi" | "oci" | "file";
  /** The package, image or path, as its registry names it. */
  name: string;
  /** The exact version that ran: never a range, a dist-tag or `latest`. Absent for a file. */
  version?: string;
  /**
   * A content address for exactly those bytes: npm's `dist.integrity`, a PyPI distribution's
   * sha256, an OCI manifest digest, or the sha256 of the file. Absent when it could not be
   * established, which is a gap in the record rather than a claim about the artifact.
   */
  integrity?: string;
  /**
   * How the invocation asked for it -- `@1.2.3`, `^1`, or nothing at all. Kept because it is the
   * actionable half: a server that floats will move on its own, and the fix is in the config.
   */
  requested?: string;
  /**
   * Every file published for this release, by name, with its sha256. PyPI only.
   *
   * `integrity` covers one file -- the sdist, or the first universal wheel -- and that is rarely
   * the one an installer runs: uv and pip take the best wheel for the platform. PyPI also lets a
   * maintainer add a file to a release after it is published. So a platform wheel added to a
   * pinned version, or the pinned file removed so another is chosen, changed what ran and left
   * `integrity` where it was. The release is pinned as the set of its files.
   */
  files?: Record<string, string>;
}

/**
 * What else decides the code a stdio server runs, beside the artifact `provenance` names.
 *
 * Provenance pins `server.js`, or `pkg@1.2.3`. The process that starts can still load other code:
 * `NODE_OPTIONS=--import=./x.mjs` in its environment, `node-options` or `script-shell` in a
 * project `.npmrc` that `npx` reads, a `-r ./hook.js` preload, or the script a runner is handed
 * (`npx tsx server.ts` pins tsx, and server.ts is the server). Each of those changed what ran with
 * the transport, the provenance and the surface all as they were, and `check` passed.
 *
 * Outside the server digest, like provenance and for the same reason: a lock written before this
 * existed has none, and folding it into the digest would make every such lock drift on the day
 * this tool is upgraded. A server entry without it is "not recorded" and compares as nothing; one
 * with it, even empty, is recorded, and any difference is a change. That is why a stdio server is
 * always written with it, as `{}` when there is nothing to say: absence has to keep meaning "this
 * lock predates the field", or adding the first variable would compare as nothing.
 *
 * Every value here is one the configuration or the repository states, so the lock reads the same
 * on a laptop and in CI. Nothing machine-local is hashed: a user's own `~/.npmrc` is checked for
 * settings that run other code and reported, never pinned.
 */
export interface LockedLaunch {
  /**
   * Environment variables that decide which code loads (`NODE_OPTIONS`, `PYTHONPATH`,
   * `LD_PRELOAD`, `npm_config_*`, `PATH`, ...), with their values as the configuration writes
   * them: `${VAR}` stays `${VAR}`. Not credentials, and a name that says it is one is left out.
   */
  env?: Record<string, string>;
  /** The `envFile` the configuration names, as written. Its code-loading values are in `env`. */
  envFile?: string;
  /**
   * The launcher's configuration files that live in the project (`.npmrc`, `.yarnrc.yml`,
   * `bunfig.toml`), by repo-relative path, with the sha256 of what each sets: comments, blank lines
   * and credentials are left out, and a file with nothing else in it is not listed. Any edit to a
   * setting is a change.
   */
  config?: Record<string, string>;
  /**
   * Files the command loads besides its entry point -- a preload (`-r`, `--import`, `--loader`),
   * or the script a runner is given -- by repo-relative path, with the sha256 of each.
   */
  files?: Record<string, string>;
}

/**
 * How a server whose code is in its plugin was measured: from which of its plugin's files.
 *
 * Its tools are a function of files the plugin's pin already holds, so they are compared only when
 * they are measured again, which `init` and `review` do and `check` never does. While the plugin's
 * files are the ones measured, the pinned tools stand for them; once they are not, a change to the
 * plugin is reported as one, and the tools are measured again or dropped when it is accepted.
 */
export interface LockedSandbox {
  /** The digest of the plugin's file map the server was started from: the plugin subject's `digest` then. */
  files: string;
}

/**
 * A surface that was not read in full: a listing that did not end, or that changed while it was
 * being read. Every reason is a fact the protocol stated, never a guess from a tool's name.
 */
export interface LockedCoverage {
  complete: false;
  reasons: string[];
}

export interface LockedServerInfo {
  name?: string;
  title?: string;
  version?: string;
  description?: string;
  websiteUrl?: string;
  /** Recorded since a security review: a server could point its icon at any URL and compare clean. */
  icons?: LockedIcon[];
}

export interface LockedAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Annotations resolved against the spec's defaults. See docs/lockfile.md §4. */
export interface LockedBehavior {
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  openWorld: boolean;
}

export interface LockedIcon {
  src: string;
  mimeType?: string;
  sizes?: string[];
  theme?: "light" | "dark";
}

export interface LockedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonObject;
  outputSchema?: JsonObject;
  annotations?: LockedAnnotations;
  behavior: LockedBehavior;
  /** `propertyPath -> HeaderName`, sorted. Derived from `x-mcp-header`. */
  headerParams?: string[];
  icons?: LockedIcon[];
  /**
   * How the tool may be run (`taskSupport`: forbidden, optional, required). A tool that started
   * requiring to be run as a task behaves differently for every client, and was not recorded.
   */
  execution?: JsonObject;
  meta?: JsonObject;
  digest: string;
}

export interface LockedResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  annotations?: JsonObject;
  icons?: LockedIcon[];
  meta?: JsonObject;
  digest: string;
}

export interface LockedResourceTemplate {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  annotations?: JsonObject;
  icons?: LockedIcon[];
  meta?: JsonObject;
  digest: string;
}

export interface LockedPromptArgument {
  name: string;
  title?: string;
  description?: string;
  required?: boolean;
}

export interface LockedPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: LockedPromptArgument[];
  icons?: LockedIcon[];
  meta?: JsonObject;
  digest: string;
}

/** What every pinned thing carries, whatever it is. */
export interface LockedSubjectBase {
  kind: SubjectKind;
  source: LockedSource;
  digest: string;
}

/** An MCP server's declared capability surface. The first subject kind; `plugin` is the second. */
export interface LockedMcpServer extends LockedSubjectBase {
  kind: "mcp-server";
  transport: LockedTransport;
  /** What the command resolved to. Stdio only, and only when it could be established. */
  provenance?: LockedProvenance;
  /** What else decides the code it runs. Stdio only; absent in a lock that predates it. */
  launch?: LockedLaunch;
  /**
   * Present on a credential profile's reading (`policy.credentials`): the configured server it
   * was read from, and the profile. Outside the digest, like `source`: it says how the surface was
   * read, not what the surface is.
   */
  credential?: { server: string; profile: string };
  /**
   * Present only when the listing this entry was built from is known to be incomplete. Outside
   * the digest, like provenance: it says how much of the surface was seen, not what the surface is.
   */
  coverage?: LockedCoverage;
  /**
   * Present on a server whose code is in its plugin, when its surface was read by starting it in a
   * sandbox (no network, the plugin read-only, nothing from the machine) rather than from where it
   * runs. Outside the digest, like `coverage`: it says how the surface was read. A lock holding one
   * is version 5.
   */
  sandbox?: LockedSandbox;
  protocol: LockedProtocol;
  serverInfo?: LockedServerInfo;
  capabilities?: JsonObject;
  instructions?: string;
  tools?: LockedTool[];
  resources?: LockedResource[];
  resourceTemplates?: LockedResourceTemplate[];
  prompts?: LockedPrompt[];
}

/**
 * Where a plugin's marketplace comes from, as the settings file declares it, reduced to what says
 * where the content is: no header values, which can be credentials, and no `headersHelper`, which
 * is a command and is never run. `source` is the type, as the clients spell it.
 */
export interface LockedMarketplaceSource {
  source: "github" | "git" | "url" | "file" | "directory" | "settings";
  /** `github`: `owner/repo`. */
  repo?: string;
  /** `git` and `url`, without a query string or userinfo. */
  url?: string;
  /** `github` and `git`: the branch, tag or commit asked for. Absent: the default branch. */
  ref?: string;
  /** `github` and `git`: the marketplace file inside the repository. `file` and `directory`: the repo-relative path. */
  path?: string;
  /** `github` and `git`: the directories a sparse checkout keeps. */
  sparsePaths?: string[];
  /** `url`: the names of the headers sent, never their values. */
  headerKeys?: string[];
  /** A marketplace the client knows without being told, such as `claude-plugins-official`. */
  builtIn?: true;
}

/** The marketplace a plugin was found in, and the commit its catalogue was read at. */
export interface LockedPluginMarketplace {
  source: LockedMarketplaceSource;
  /** The commit `marketplace.json` was read at. Absent for a source that is not a git repository. */
  commit?: string;
}

/**
 * Where a plugin's files came from, as its marketplace entry asks and as it resolved.
 *
 * `type`, the location (`repo`, `url`, `package`, `path`) and `requested` say where the entry
 * points; a change to any of them is `plugin.source.changed`. `commit`, `version`, `integrity` and
 * `sha256` say what that resolved to on this run, and a commit or version moving on its own is not
 * drift: only the files are pinned. An `integrity` or `sha256` that moves while every file hashes the
 * same is `plugin.source.changed` too: the same files from different bytes.
 */
export interface LockedPluginOrigin {
  /** `relative` for a directory inside the marketplace; otherwise the entry's source type. */
  type: "relative" | "github" | "url" | "git-subdir" | "npm" | "archive";
  repo?: string;
  url?: string;
  package?: string;
  /** `relative`: the directory in the marketplace. `git-subdir`: the subdirectory of the repository. */
  path?: string;
  /** The `sha`, `ref`, npm version or dist-tag the entry asks for. Absent: the default branch, or npm's `latest`. */
  requested?: string;
  /** The commit the files were read at. */
  commit?: string;
  /** npm: the exact version the registry gave. */
  version?: string;
  /** npm: the tarball's `dist.integrity`. */
  integrity?: string;
  /** archive: the sha256 of the downloaded file. */
  sha256?: string;
}

/** What `unaudited` records for a plugin that could not be pinned: how it is sourced. */
export interface LockedPluginWhence {
  marketplace: LockedMarketplaceSource;
  /** The marketplace entry's source, when the entry could be read, as `origin` would record it or as written for a `command`. */
  origin?: JsonObject;
}

/** Where the plugin is enabled. `alsoIn` names the other settings files that enable it too. */
export interface LockedPluginSource extends LockedSource {
  alsoIn?: string[];
}

/**
 * A plugin a project's settings enable, pinned by the hash of every file in it.
 *
 * Hashes and not text: committing the files would copy other people's plugins into every
 * repository that uses them, which is a licence question as well as bulk. `marketplace` and
 * `origin` give the reviewer a commit to compare, so a change names the file that moved and links
 * to the lines.
 *
 * The digest covers `files` and nothing else, as the server digest leaves out `provenance`: a
 * commit that moves while every file stays the same is not drift.
 */
export interface LockedPlugin extends LockedSubjectBase {
  kind: "plugin";
  source: LockedPluginSource;
  marketplace: LockedPluginMarketplace;
  origin: LockedPluginOrigin;
  /** The version the plugin says it is: its manifest's, else its marketplace entry's. */
  version?: string;
  /**
   * Every file, by path inside the plugin, with its sha256. `marketplace-entry.json` is the
   * marketplace's entry for the plugin, written out as canonical JSON, because under strict mode
   * an entry can add commands, agents, skills and hooks of its own.
   */
  files: Record<string, string>;
}

/**
 * Every kind of thing the lock pins. A kind added here makes every consumer that switches on
 * `kind` fail to compile until it handles the new branch.
 */
export type LockedSubject = LockedMcpServer | LockedPlugin;

/** The subject key a plugin is pinned under. The prefix keeps it apart from any MCP server's name. */
export function pluginKey(plugin: string, marketplace: string): string {
  return `${PLUGIN_KEY_PREFIX}${plugin}@${marketplace}`;
}

/** No MCP server may be named with this prefix; `init` and `check` refuse one that is. */
export const PLUGIN_KEY_PREFIX = "plugin:";

/**
 * Between a plugin's key and the name of a server it brings, as a report names a file in a plugin.
 * No plugin key can hold it (each reader's keys are printable ASCII), and no configured server can
 * start with `plugin:`, so a key with both is a plugin's server and nothing else.
 */
export const PLUGIN_SERVER_SEPARATOR = " \u203a ";

/**
 * The subject key of a server a plugin brings: `<plugin key> › <server>`. When the clients that
 * enable the plugin read that server differently, each reading is pinned on its own, and the key
 * names the first client that reads it so: `<plugin key> › <server> (copilot)`. A server's name is
 * printable ASCII with no space, so the suffix cannot be part of one.
 */
export function pluginServerKey(plugin: string, server: string, client?: string): string {
  return `${plugin}${PLUGIN_SERVER_SEPARATOR}${server}${client === undefined ? "" : ` (${client})`}`;
}

/** Whether a subject key, or the key of an agreement in `unaudited`, is a server a plugin brings. */
export function isPluginServerKey(key: string): boolean {
  return key.startsWith(PLUGIN_KEY_PREFIX) && key.includes(PLUGIN_SERVER_SEPARATOR);
}

/** The plugin key in a plugin server's key, or nothing when the key is not one. */
export function pluginOfServerKey(key: string): string | undefined {
  return isPluginServerKey(key) ? key.slice(0, key.indexOf(PLUGIN_SERVER_SEPARATOR)) : undefined;
}

/** Whether a subject is an MCP server a plugin brings, rather than one a config defines. */
export function isPluginServer(subject: LockedSubject | undefined): subject is LockedMcpServer {
  return isMcpServer(subject) && typeof subject.source?.plugin === "string";
}

/**
 * Whether a subject is an MCP server. Anything that is not a plugin is: every subject was a server
 * before there was a second kind, and an entry built in memory without a `kind` is one of those.
 * The parser never yields one without it.
 */
export function isMcpServer(subject: LockedSubject | undefined): subject is LockedMcpServer {
  return subject !== undefined && subject !== null && (subject as { kind?: unknown }).kind !== "plugin";
}

export function isPlugin(subject: LockedSubject | undefined): subject is LockedPlugin {
  return subject?.kind === "plugin";
}

/** The MCP servers in a lock, by name: what every server-only feature (policy, run) reads. */
export function mcpServers(lock: Pick<Lockfile, "subjects">): Array<[string, LockedMcpServer]> {
  return Object.entries(lock.subjects ?? {}).filter((entry): entry is [string, LockedMcpServer] => isMcpServer(entry[1]));
}

/** The plugins in a lock, by subject key. */
export function plugins(lock: Pick<Lockfile, "subjects">): Array<[string, LockedPlugin]> {
  return Object.entries(lock.subjects ?? {}).filter((entry): entry is [string, LockedPlugin] => isPlugin(entry[1]));
}

/** Anything in the lock that carries its own digest and is matched by a stable key. */
export type LockedMember = LockedTool | LockedResource | LockedResourceTemplate | LockedPrompt;
