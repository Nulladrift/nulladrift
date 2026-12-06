/**
 * Each client's allowlist format, written from a `PolicyInput`, and compared against a deployed copy.
 *
 * The formats were checked against each vendor's documentation on 30 November 2026; the record,
 * with links and what was not stated, is `docs/policy-formats.md`. Where a format cannot express a
 * server exactly, the server is left out with a reason rather than written loosely: an allowlist
 * entry that matches more than the approved server is worse than none, because it is trusted.
 */
import { digest, stableKey, toJson } from "../lock/canonical";
import { distinctEntries, type PolicyClient, type PolicyEntry, type PolicyInput, type PolicyNote } from "./model";

/** One generated file: where it goes under the output directory, and what it holds. */
export interface PolicyFile {
  client: PolicyClient;
  /** Relative, forward slashes; fixed per client, never derived from server names. */
  path: string;
  content: string;
}

export interface PolicyOutput {
  files: PolicyFile[];
  /** Servers a particular client's format cannot name exactly. */
  notes: PolicyNote[];
}

/** A stable fingerprint of what a policy approves and refuses, for comparing exports over time. */
export function policyDigest(input: PolicyInput): string {
  return digest(toJson({ allow: input.allow, deny: input.deny }));
}

type Matcher = { serverCommand: string[] } | { serverUrl: string };

/*
 * Claude Code and Copilot read `*` in `serverUrl` as a wildcard, so a URL that contains one would
 * allow more than the approved server. Commands are compared exactly in both, with no wildcards.
 */
function settingsMatchers(entries: PolicyEntry[], client: PolicyClient, notes: PolicyNote[]): Matcher[] {
  return distinctEntries(entries).flatMap((entry): Matcher[] => {
    if (entry.command !== undefined) return [{ serverCommand: entry.command }];
    if (entry.url!.includes("*")) {
      notes.push({ server: entry.name, client, reason: "its address contains `*`, which this client reads as a wildcard" });
      return [];
    }
    return [{ serverUrl: entry.url! }];
  });
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/**
 * Claude Code: a drop-in for `managed-settings.d/`, so an administrator's own managed settings are
 * merged with it rather than replaced. `allowManagedMcpServersOnly` stops user, project and local
 * settings from widening the list; the denylist merges from every scope regardless.
 */
function claudeCode(input: PolicyInput, notes: PolicyNote[]): PolicyFile {
  return {
    client: "claude-code",
    path: "claude-code/managed-settings.d/50-nulladrift.json",
    content: json({
      allowManagedMcpServersOnly: true,
      allowedMcpServers: settingsMatchers(input.allow, "claude-code", notes),
      deniedMcpServers: settingsMatchers(input.deny, "claude-code", notes),
    }),
  };
}

/** GitHub Copilot: `copilot/managed-settings.json`, read from the organization's `.github-private` repository. */
function copilot(input: PolicyInput, notes: PolicyNote[]): PolicyFile {
  return {
    client: "copilot",
    path: "copilot/managed-settings.json",
    content: json({
      allowedMcpServers: settingsMatchers(input.allow, "copilot", notes),
      deniedMcpServers: settingsMatchers(input.deny, "copilot", notes),
    }),
  };
}

/**
 * What stops a stdio server being named in Cursor, which compares the command and its arguments
 * joined by single spaces, with `*` as a wildcard and no escape for it.
 *
 * - A space inside an argument makes the joined string ambiguous: `["a b"]` and `["a", "b"]` read
 *   the same, so the entry would also allow the other split.
 * - A `*` cannot be written literally.
 *
 * Cursor's documentation suggests a leading `*` so that a command the shell resolves to a full
 * path still matches. That turns the entry into a suffix match: `sh -c "anything; npx -y pkg"`
 * ends the same way. So the entry is written exactly, and a client that resolves `npx` to
 * `/usr/local/bin/npx` needs the absolute form added by hand (see the generated README).
 */
function cursorCommandProblem(command: string[]): string | undefined {
  if (command.some((part) => /\s/.test(part))) return "an argument contains a space, and Cursor joins arguments with spaces, so the entry would also allow a different split";
  if (command.some((part) => part.includes("*"))) return "it contains `*`, which Cursor reads as a wildcard and cannot escape";
  return undefined;
}

function cursor(input: PolicyInput, notes: PolicyNote[]): PolicyFile[] {
  const dashboard: string[] = [];
  const permissions: string[] = [];
  for (const entry of distinctEntries(input.allow)) {
    if (entry.command !== undefined) {
      const problem = cursorCommandProblem(entry.command);
      if (problem !== undefined) {
        notes.push({ server: entry.name, client: "cursor", reason: problem });
        continue;
      }
      const joined = entry.command.join(" ");
      dashboard.push(joined);
      /*
       * `server:tool`, where `server` is the joined command. How a `:` inside the command would be
       * read is not documented, so such a server goes in the dashboard list only.
       */
      if (joined.includes(":")) notes.push({ server: entry.name, client: "cursor", partial: true, reason: "its command contains `:`, which `permissions.json` uses to separate server and tool; it is in the dashboard list only" });
      else permissions.push(`${joined}:*`);
    } else if (entry.url!.includes("*")) {
      notes.push({ server: entry.name, client: "cursor", reason: "its address contains `*`, which Cursor reads as a wildcard" });
    } else {
      dashboard.push(entry.url!);
      notes.push({ server: entry.name, client: "cursor", partial: true, reason: "a remote server can be allowed from the dashboard list only; how a URL is written in `permissions.json` is not documented" });
    }
  }
  return [
    { client: "cursor", path: "cursor/dashboard-allowlist.txt", content: dashboard.map((line) => `${line}\n`).join("") },
    { client: "cursor", path: "cursor/permissions.json", content: json({ mcpAllowlist: permissions }) },
  ];
}

/** A TOML basic string: quotes, backslashes and every control character escaped. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function tomlString(value: string): string {
  let out = '"';
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (character === '"') out += '\\"';
    else if (character === "\\") out += "\\\\";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += character;
  }
  return `${out}"`;
}

/**
 * Codex: a fragment for `requirements.toml`. Codex enables a server only when both its name and
 * how it runs match an entry, so the lock's server name is part of the policy. The structured
 * command form compares the executable, the argument count and each argument in order; every
 * argument is an `exact` rule. Codex has no denylist: anything not listed is refused.
 *
 * One line per entry: TOML 1.0 does not allow line breaks inside an inline table.
 */
function codex(input: PolicyInput, notes: PolicyNote[]): PolicyFile {
  const lines = ["# MCP servers approved in Nulladrift. Merge into requirements.toml; servers not listed here are disabled.", ""];
  /*
   * One identity per name: a second table with the same key is not valid TOML, and Codex matches
   * the name as well as what runs. A name approved in several forms keeps the first, in the
   * input's order, and the rest are reported.
   */
  const named = new Set<string>();
  for (const entry of input.allow) {
    // A lone surrogate is not a character TOML can hold, and written out it becomes U+FFFD, so two such names would be one key.
    if (LONE_SURROGATE.test(entry.name)) {
      notes.push({ server: entry.name, client: "codex", reason: "its name holds a lone surrogate, which a TOML key cannot hold" });
      continue;
    }
    if (named.has(entry.name)) {
      notes.push({ server: entry.name, client: "codex", reason: "it is approved in more than one form under this name, and Codex allows one per name; the first is listed" });
      continue;
    }
    named.add(entry.name);
    lines.push(`[mcp_servers.${tomlString(entry.name)}.identity]`);
    if (entry.command !== undefined) {
      const [executable, ...args] = entry.command;
      const rules = args.map((arg) => `{ match = "exact", value = ${tomlString(arg)} }`).join(", ");
      lines.push(`command = { executable = ${tomlString(executable!)}, args = [${rules}] }`);
    } else {
      lines.push(`url = ${tomlString(entry.url!)}`);
    }
    lines.push("");
  }
  return { client: "codex", path: "codex/requirements.toml", content: `${lines.join("\n").trimEnd()}\n` };
}

/** The files for the given clients, and the servers each could not name. */
export function generatePolicies(input: PolicyInput, clients: readonly PolicyClient[]): PolicyOutput {
  const notes: PolicyNote[] = [];
  const files: PolicyFile[] = [];
  for (const client of clients) {
    if (client === "claude-code") files.push(claudeCode(input, notes));
    if (client === "copilot") files.push(copilot(input, notes));
    if (client === "cursor") files.push(...cursor(input, notes));
    if (client === "codex") files.push(codex(input, notes));
  }
  return { files, notes };
}

/** What a deployed policy allows or refuses differently from the approved state. */
export interface PolicyDrift {
  /** Allowed by the deployed policy, but not approved: the dangerous direction. */
  allowsUnapproved: string[];
  /** Approved, but not allowed by the deployed policy. */
  missesApproved: string[];
  /** Refused by the approved state, but not by the deployed policy. */
  missingDenials: string[];
  /** Anything else that weakens the policy, in words. */
  problems: string[];
}

export function hasDrift(drift: PolicyDrift): boolean {
  return drift.allowsUnapproved.length + drift.missesApproved.length + drift.missingDenials.length + drift.problems.length > 0;
}

function describeMatcher(matcher: unknown): string {
  if (matcher !== null && typeof matcher === "object") {
    const record = matcher as Record<string, unknown>;
    if (Array.isArray(record["serverCommand"])) return `command: ${(record["serverCommand"] as unknown[]).map(String).join(" ")}`;
    if (typeof record["serverUrl"] === "string") return `url: ${record["serverUrl"]}`;
    if (typeof record["serverName"] === "string") return `name: ${record["serverName"]} (a label, which does not identify what runs)`;
  }
  return `unrecognized entry: ${JSON.stringify(matcher)}`;
}

function difference(left: unknown[], right: unknown[]): string[] {
  const keys = new Set(right.map((item) => stableKey(item)));
  return left.filter((item) => !keys.has(stableKey(item))).map(describeMatcher);
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const isTable = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** One Codex argument rule, as Codex's `McpServerValueMatcher` reads it: `value` for exact and prefix, `expression` for regex, nothing else. */
function codexMatcher(rule: unknown, what = "an argument rule"): { match: string; value: string } | string {
  if (!isTable(rule)) return `${what} is not a table`;
  const { match, ...rest } = rule;
  const key = match === "regex" ? "expression" : "value";
  if (match !== "exact" && match !== "prefix" && match !== "regex") return `\`match\` is ${JSON.stringify(match)}, not exact, prefix or regex`;
  if (Object.keys(rest).length !== 1 || typeof rest[key] !== "string") return `a ${match} rule takes \`${key}\` and nothing else`;
  return { match, value: rest[key] };
}

type CodexIdentity = { command: string } | { executable: string; args: Array<{ match: string; value: string }> } | { url: { match: string; value: string } };

/**
 * A server's `identity` in a Codex `requirements.toml` (`protocol/src/mcp_policy.rs`): a bare
 * `command`, which matches whatever the arguments are; a structured command, whose executable,
 * argument count and each argument must match; or a URL, exactly or by a rule. A plain `url`
 * string and an exact URL rule mean the same, so they compare the same. A reason when it is none.
 */
function codexIdentity(entry: unknown): CodexIdentity | string {
  if (!isTable(entry) || !isTable(entry["identity"])) return "it has no `identity` table";
  const { command, url } = entry["identity"];
  if (typeof command === "string") return { command };
  if (isTable(command)) {
    const { executable, args, ...rest } = command;
    if (typeof executable !== "string" || !Array.isArray(args) || Object.keys(rest).length > 0) return "`command` takes `executable` and `args` and nothing else";
    const rules = args.map((rule) => codexMatcher(rule));
    const bad = rules.find((rule): rule is string => typeof rule === "string");
    return bad ?? { executable, args: rules as Array<{ match: string; value: string }> };
  }
  if (command !== undefined) return "`command` is neither a string nor a table";
  if (typeof url === "string") return { url: { match: "exact", value: url } };
  if (url !== undefined) {
    const rule = codexMatcher(url, "`url`");
    return typeof rule === "string" ? rule : { url: rule };
  }
  return "its `identity` has no `command` or `url`";
}

function describeCodex(name: string, identity: CodexIdentity): string {
  const rule = ({ match, value }: { match: string; value: string }) => (match === "exact" ? value : `<${match} ${value}>`);
  if ("command" in identity) return `${name}: command ${identity.command}, with any arguments`;
  if ("executable" in identity) return `${name}: command ${[identity.executable, ...identity.args.map(rule)].join(" ")}`;
  return `${name}: url ${rule(identity.url)}`;
}

/**
 * Compare a deployed Codex `requirements.toml` with the one the approved state would generate,
 * both already parsed from TOML (core reads no TOML itself).
 *
 * Codex enables a server only when an entry under `[mcp_servers]` has its name and an identity it
 * matches, so an entry is its name and its identity together. A rule broader than `exact`
 * (`prefix`, `regex`, a bare command) is never what the export writes, so it is reported as
 * allowing what is not approved. Codex has no denylist. Only `mcp_servers` is read, so the file may
 * hold other requirements; a plugin's own `mcp_servers` is not compared.
 */
export function compareCodexRequirements(expected: unknown, deployed: unknown): PolicyDrift {
  const drift: PolicyDrift = { allowsUnapproved: [], missesApproved: [], missingDenials: [], problems: [] };
  const servers = isTable(deployed) ? deployed["mcp_servers"] : undefined;
  if (servers === undefined) drift.problems.push("`mcp_servers` is not set, so Codex allows every MCP server");
  else if (!isTable(servers)) drift.problems.push("`mcp_servers` is not a table, so Codex cannot read it as an allowlist");

  const entries = (table: unknown, problems?: string[]): Map<string, string> => {
    const out = new Map<string, string>();
    for (const [name, entry] of Object.entries(isTable(table) ? table : {})) {
      const identity = codexIdentity(entry);
      if (typeof identity === "string") {
        problems?.push(`${name}: not an entry Codex can read (${identity})`);
        continue;
      }
      out.set(stableKey({ name, identity }), describeCodex(name, identity));
    }
    return out;
  };
  const want = entries(isTable(expected) ? expected["mcp_servers"] : undefined);
  const have = entries(servers, drift.problems);
  drift.allowsUnapproved = [...have].filter(([key]) => !want.has(key)).map(([, text]) => text);
  drift.missesApproved = [...want].filter(([key]) => !have.has(key)).map(([, text]) => text);
  return drift;
}

/**
 * Compare a deployed policy file with what the approved state would generate.
 *
 * Supports the JSON formats: Claude Code and Copilot settings, and Cursor's `permissions.json`.
 * Only the MCP keys are read, so a deployed file may carry other settings. Codex's TOML is
 * compared by `compareCodexRequirements`, from parsed TOML; Cursor's dashboard list is not
 * compared.
 */
export function comparePolicy(client: PolicyClient, expectedContent: string, deployedContent: string): PolicyDrift {
  const drift: PolicyDrift = { allowsUnapproved: [], missesApproved: [], missingDenials: [], problems: [] };
  let deployed: unknown;
  try {
    deployed = JSON.parse(deployedContent);
  } catch {
    drift.problems.push("the deployed file is not valid JSON, and a client that cannot read it may ignore it or refuse everything");
    return drift;
  }
  if (deployed === null || typeof deployed !== "object" || Array.isArray(deployed)) {
    drift.problems.push("the deployed file is not a JSON object");
    return drift;
  }
  const expected = JSON.parse(expectedContent) as Record<string, unknown>;
  const actual = deployed as Record<string, unknown>;

  /*
   * A key that is there but is not a list is not an allowlist a client can read: one ignores it and
   * allows every server. Read as empty, it compared equal to a lock that approves nothing.
   */
  for (const key of client === "cursor" ? ["mcpAllowlist"] : ["allowedMcpServers", "deniedMcpServers"]) {
    if (key in actual && !Array.isArray(actual[key])) drift.problems.push(`\`${key}\` is not a list, so a client may ignore it`);
  }

  if (client === "cursor") {
    if (!("mcpAllowlist" in actual)) drift.problems.push("`mcpAllowlist` is not set, so the file restricts no MCP server");
    const want = listOf(expected["mcpAllowlist"]);
    const have = listOf(actual["mcpAllowlist"]);
    const describe = (entries: unknown[], against: unknown[]) => {
      const keys = new Set(against.map(String));
      return entries.filter((entry) => !keys.has(String(entry))).map((entry) => `pattern: ${String(entry)}`);
    };
    drift.allowsUnapproved = describe(have, want);
    drift.missesApproved = describe(want, have);
    return drift;
  }

  if (!("allowedMcpServers" in actual)) {
    drift.problems.push("`allowedMcpServers` is not set, so every server is allowed");
  }
  drift.allowsUnapproved = difference(listOf(actual["allowedMcpServers"]), listOf(expected["allowedMcpServers"]));
  drift.missesApproved = difference(listOf(expected["allowedMcpServers"]), listOf(actual["allowedMcpServers"]));
  drift.missingDenials = difference(listOf(expected["deniedMcpServers"]), listOf(actual["deniedMcpServers"]));
  if (client === "claude-code" && actual["allowManagedMcpServersOnly"] !== true) {
    drift.problems.push("`allowManagedMcpServersOnly` is not `true`, so user and project settings can widen the allowlist");
  }
  return drift;
}

