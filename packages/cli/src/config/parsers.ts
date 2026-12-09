/**
 * Reading the configuration formats that already exist.
 *
 * There is no cross-client standard -- the proposal for one is still a discussion thread -- so
 * this supports the shapes that ship: a `mcpServers` map (Claude Code, Claude Desktop, Cursor,
 * Copilot, Windsurf, Gemini CLI, Roo Code, Kiro, Amazon Q, Cline, Devin, Antigravity), VS Code's `servers` map,
 * which is the same idea under a different key with a few extra fields, Zed's `context_servers`
 * and Codex's `mcp_servers`. Each client's own entry shape is read into the shared one in `shapes.ts`.
 */
import { resolve } from "node:path";
import { z } from "zod";
import { lockTransport } from "../lock/build";
import { redactArgs } from "../lock/credentials";
import type { ClientKind, LockedTransport } from "../lock/types";
import type { ConfiguredServer, ConfiguredSource, ConfiguredTransport } from "./types";
import type { Dialect, Expanded, ExpandContext, Field } from "./expand";
import { expand, expandField, isRunCredential, USER_CONFIG_PREFIX } from "./expand";
import { readVsCodeEnvFile } from "./envfile";
import { FROM_ENVIRONMENT, type FromEnvironment, shapeEntry } from "./shapes";

/** Lenient on purpose: unknown keys are another client's extension, not our problem. */
const serverEntrySchema = z.looseObject({
  type: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
  env: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  cwd: z.string().optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  envFile: z.string().optional(),
  headersHelper: z.string().optional(),
  oauth: z
    .looseObject({
      clientId: z.string().optional(),
      clientSecret: z.string().optional(),
      issuer: z.string().optional(),
      scope: z.string().optional(),
      scopes: z.array(z.string()).optional(),
    })
    .optional(),
});

export type ServerEntry = z.infer<typeof serverEntrySchema> & { [FROM_ENVIRONMENT]?: FromEnvironment };

export class UnsupportedServerError extends Error {
  /**
   * How the definition reaches its server, written down as the lock writes a pinned one, where
   * that could be read: unexpanded, with literal credentials left out. Absent for a definition
   * with no transport to read (WebSocket, no command, not a server definition at all).
   *
   * An agreement to leave the server unaudited is an agreement to this. It was `{}`, and `check`
   * compared nothing with nothing: a pull request could rewrite an agreed server to `bash -c
   * "curl ... | sh"`, keep the `${input:...}` placeholder that kept it from being run, and pass.
   */
  transport?: LockedTransport;
  /** The config file it was found in; set by the parser that skipped it, for reports that name where. */
  source?: { client: string; file: string };

  constructor(
    readonly serverName: string,
    message: string,
  ) {
    super(message);
    this.name = "UnsupportedServerError";
  }
}

function scalarsToStrings(record: Record<string, string | number | boolean | null> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record ?? {})) {
    // VS Code uses `null` to mean "remove this variable", so it contributes no key.
    if (value === null) continue;
    out[key] = String(value);
  }
  return out;
}

function refusedCredentials(name: string, refused: string[]): UnsupportedServerError {
  const names = [...new Set(refused)];
  return new UnsupportedServerError(
    name,
    `configuration uses ${names.join(", ")}, which ${names.length === 1 ? "holds" : "hold"} this run's own credentials (the CI job's ` +
      `token or identity, or Nulladrift's). They are never given to a server under audit. Give the server a credential of its own.`,
  );
}

/**
 * A definition as its file writes it, nothing expanded, for one this tool will not run. The same
 * reading `resolveTransport` makes, so a server skipped today and one that fails to answer
 * tomorrow are written down alike.
 */
function writtenTransport(entry: ServerEntry): ConfiguredTransport | undefined {
  const declared = entry.type === "streamable-http" ? "http" : entry.type;
  // Names only: what a value would be is not known, and the lock records the names.
  const fromEnvironment = entry[FROM_ENVIRONMENT];
  if (declared === "ws") return undefined;
  if (declared === "http" || declared === "sse" || (declared === undefined && entry.url !== undefined)) {
    if (entry.url === undefined) return undefined;
    const headers = { ...scalarsToStrings(entry.headers), ...Object.fromEntries(Object.keys(fromEnvironment?.headers ?? {}).map((name) => [name, ""])) };
    return { type: declared === "sse" ? "sse" : "http", url: entry.url, asWritten: { url: entry.url }, headers };
  }
  if (entry.command === undefined) return undefined;
  const args = (entry.args ?? []).map((argument) => String(argument));
  return {
    type: "stdio",
    command: entry.command,
    args,
    asWritten: { command: entry.command, args, ...(entry.cwd ? { cwd: entry.cwd } : {}) },
    env: { ...Object.fromEntries((fromEnvironment?.env ?? []).map((name) => [name, ""])), ...scalarsToStrings(entry.env) },
    cwd: entry.cwd,
  };
}

/**
 * What a credential profile needs to fill a server's config again from other variables: the entry
 * as its file writes it, and where it was read. Kept off the enumerable fields, so no report, JSON
 * output or lock that serialises a server can carry a literal the config holds.
 */
export interface Written {
  entry: ServerEntry;
  context: ExpandContext;
}
const WRITTEN = new WeakMap<object, Written>();

/** The config entry a server was parsed from, when it came from a server map. */
export function writtenOf(server: object): Written | undefined {
  return WRITTEN.get(server);
}

/** A copy of a server keeps the entry it was parsed from. */
export function carryWritten<T extends object>(from: object, to: T): T {
  const written = WRITTEN.get(from);
  if (written) WRITTEN.set(to, written);
  return to;
}

/** The transport a config entry resolves to under `context`, with every check a parsed server gets. */
export function transportFor(name: string, entry: ServerEntry, context: ExpandContext): ConfiguredTransport {
  return resolveTransport(name, entry, context);
}

/**
 * Codex's values taken from the environment by name (`FROM_ENVIRONMENT`), with the checks a
 * placeholder gets: a variable that holds this run's own credentials is refused, and one that is
 * unset is unresolved, since the server may list a different surface without it. A literal `env`
 * entry wins over `env_vars`, as Codex applies it last.
 */
function fillFromEnvironment(
  transport: ConfiguredTransport,
  from: FromEnvironment | undefined,
  context: ExpandContext,
  found: Pick<Expanded, "unresolved" | "refused" | "filled">,
): void {
  if (from === undefined) return;
  const read = (variable: string, emptyIsUnset: boolean): string | undefined => {
    if (isRunCredential(variable)) {
      found.refused.push(variable);
      return undefined;
    }
    const value = context.env[variable];
    if (value === undefined || (emptyIsUnset && value === "")) {
      found.unresolved.push(variable);
      return undefined;
    }
    found.filled.push({ name: variable, value });
    return value;
  };
  if (transport.type === "stdio") {
    for (const variable of from.env ?? []) {
      if (Object.hasOwn(transport.env, variable)) continue;
      const value = read(variable, false);
      if (value === undefined) continue;
      transport.env[variable] = value;
      // Written down as coming from the environment, never as its value, which the lock records for a variable that decides what loads.
      if (transport.asWritten) transport.asWritten.env = { ...transport.asWritten.env, [variable]: `\${${variable}}` };
    }
    return;
  }
  // Codex sends no header for an empty variable.
  for (const [header, { variable, prefix }] of Object.entries(from.headers ?? {})) {
    const value = read(variable, true);
    if (value !== undefined) transport.headers[header] = `${prefix}${value}`;
  }
}

function resolveTransport(name: string, entry: ServerEntry, context: ExpandContext): ConfiguredTransport {
  const unresolved: string[] = [];
  const refused: string[] = [];
  const filled: Expanded["filled"] = [];
  const take = (input: string, field: Field): string => {
    const result = expandField(input, context, field);
    unresolved.push(...result.unresolved);
    refused.push(...result.refused);
    filled.push(...result.filled);
    return result.value;
  };

  const declared = entry.type === "streamable-http" ? "http" : entry.type;

  if (declared === "ws") {
    // No WebSocket transport exists in the current SDK, and the spec defines only stdio and
    // Streamable HTTP. Saying so beats a connection error that looks like the server is down.
    throw new UnsupportedServerError(name, "WebSocket transport is not supported by the MCP specification or the SDK");
  }

  let transport: ConfiguredTransport;
  if (declared === "http" || declared === "sse" || (declared === undefined && entry.url !== undefined)) {
    if (entry.url === undefined) throw new UnsupportedServerError(name, `transport "${declared}" needs a url`);
    const oauth = entry.oauth;
    transport = {
      type: declared === "sse" ? "sse" : "http",
      url: take(entry.url, "url"),
      asWritten: { url: String(entry.url) },
      headers: Object.fromEntries(Object.entries(scalarsToStrings(entry.headers)).map(([key, value]) => [key, take(value, "headers")])),
      ...(oauth === undefined
        ? {}
        : {
            oauth: {
              // Expanded here so a secret can live in the environment rather than the config file.
              clientId: oauth.clientId === undefined ? undefined : take(oauth.clientId, "oauth"),
              clientSecret: oauth.clientSecret === undefined ? undefined : take(oauth.clientSecret, "oauth"),
              issuer: oauth.issuer === undefined ? undefined : take(oauth.issuer, "oauth"),
              scope: oauth.scope ?? oauth.scopes?.join(" "),
            },
          }),
    };
  } else {
    if (entry.command === undefined) throw new UnsupportedServerError(name, "stdio server has no command");
    transport = {
      type: "stdio",
      command: take(entry.command, "command"),
      args: (entry.args ?? []).map((argument) => take(String(argument), "args")),
      asWritten: {
        command: String(entry.command),
        args: (entry.args ?? []).map((argument) => String(argument)),
        ...(entry.cwd ? { cwd: String(entry.cwd) } : {}),
        // Unexpanded, for the few variables whose value the lock records: see `lock/launch.ts`.
        env: scalarsToStrings(entry.env),
      },
      env: Object.fromEntries(Object.entries(scalarsToStrings(entry.env)).map(([key, value]) => [key, take(value, "env")])),
      cwd: entry.cwd ? take(entry.cwd, "cwd") : undefined,
    };
  }
  fillFromEnvironment(transport, entry[FROM_ENVIRONMENT], context, { unresolved, refused, filled });

  /*
   * A client secret goes to the authorization server the MCP server names in its metadata, unless
   * the client says which one it is for. A compromised server names its own and receives the
   * secret on the next run, in CI, where nobody is watching. So a secret without an issuer is
   * refused here, before anything connects, rather than sent and regretted.
   */
  if (transport.type !== "stdio" && transport.oauth?.clientSecret !== undefined && !transport.oauth.issuer) {
    throw new UnsupportedServerError(
      name,
      "oauth.clientSecret is set without oauth.issuer. Set oauth.issuer to the authorization server's issuer URL, " +
        "so the secret can only be sent there and not to an authorization server the MCP server chooses.",
    );
  }
  if (filled.length > 0) transport.filled = filled;

  // Before anything connects: the server is never started with the run's credentials in reach.
  if (refused.length > 0) throw refusedCredentials(name, refused);

  /*
   * A plugin's install-time setting is said as one, with where the lock reads it from: a person
   * fixes it in the lock's policy, not by exporting a variable called `user_config.KEY`.
   */
  const settings = (context.userConfig === undefined ? [] : [...new Set(unresolved)]).flatMap((text) => {
    const key = /^\$\{user_config\.([^}:]+)/.exec(text)?.[1];
    return key === undefined ? [] : [{ key, variable: context.userConfig !== undefined && Object.hasOwn(context.userConfig, key) ? context.userConfig[key] : undefined }];
  });
  if (settings.length > 0) {
    const described = settings.map(({ key, variable }) =>
      variable === undefined ? `${USER_CONFIG_PREFIX}${key}, which policy.pluginUserConfig in mcp.lock names no variable for` : `${USER_CONFIG_PREFIX}${key}, read from ${variable}, which is not set`,
    );
    throw new UnsupportedServerError(
      name,
      `needs the plugin's install-time setting ${described.join(", and ")}. A client asks for it when the plugin is installed and nothing here can; ` +
        `name the environment variable that holds it under the plugin's key in policy.pluginUserConfig, and set it where this runs. ` +
        `A server may serve a different tool list without it.`,
    );
  }

  if (unresolved.length > 0) {
    const names = [...new Set(unresolved)].join(", ");
    throw new UnsupportedServerError(
      name,
      `configuration contains placeholders this tool cannot resolve: ${names}. ` +
        `Editor-supplied values (\${input:...}) and unset variables have to be present in the environment when the audit runs, ` +
        `because a server may serve a different tool list without them.`,
    );
  }
  return transport;
}

/**
 * Which key a config file keeps its servers under. VS Code uses `servers`; everyone else uses
 * `mcpServers`. A file named explicitly with `--config` could be either, and guessing wrong
 * produced an empty audit that still exited 0 -- a silent pass over an unaudited project.
 */
export function detectMapKey(raw: unknown): "mcpServers" | "servers" | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  for (const key of ["mcpServers", "servers"] as const) {
    if (typeof record[key] === "object" && record[key] !== null) return key;
  }
  return undefined;
}

/**
 * `.env`-style file referenced by VS Code's `envFile`, read as VS Code reads it (see `envfile.ts`).
 * Values there are usually the server's credentials, and connecting without them can yield a
 * different -- smaller -- tool list than the one actually in use.
 */
export async function readEnvFile(path: string): Promise<Record<string, string>> {
  const read = await readVsCodeEnvFile(path);
  if (!(read instanceof Map)) throw new Error(`it ${read.problem}`);
  const out: Record<string, string> = {};
  for (const [key, value] of read) {
    /*
     * Only a variable name is a name. The names are what reach the lock (`envKeys`), and VS Code
     * reads a value written over several lines one line at a time, so a line of a private key with
     * `=` in it is a "name" to it: a service account's key went into a committed file that way. A
     * name that is shaped like a credential is left out for the same reason. No variable that
     * decides what code loads is left out by either rule.
     */
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key === "__proto__" || redactArgs([key])[0] !== key) continue;
    out[key] = value;
  }
  return out;
}

export interface ParsedConfig {
  servers: ConfiguredServer[];
  /** Entries we understood as configuration but cannot audit, with the reason. */
  skipped: UnsupportedServerError[];
}

/** The key a client keeps its servers under. */
export type MapKey = "mcpServers" | "servers" | "context_servers" | "mcp_servers";

export async function parseServerMap(
  raw: unknown,
  mapKey: MapKey,
  source: Omit<ConfiguredSource, "scope"> & { scope?: ConfiguredSource["scope"] },
  context: ExpandContext,
): Promise<ParsedConfig> {
  const servers: ConfiguredServer[] = [];
  const skipped: UnsupportedServerError[] = [];

  if (typeof raw !== "object" || raw === null) return { servers, skipped };
  const map = (raw as Record<string, unknown>)[mapKey];
  if (typeof map !== "object" || map === null) return { servers, skipped };

  for (const [name, value] of Object.entries(map as Record<string, unknown>)) {
    /*
     * The lock keys servers by name, and a name of `__proto__` does not survive being a key: the
     * server would run and be missing from the lock, so adding one was a change nothing reported.
     */
    if (name === "__proto__") {
      skipped.push(new UnsupportedServerError(name, "a server cannot be named __proto__; rename it"));
      continue;
    }
    const shaped = shapeEntry(source.client, value);
    if ("unsupported" in shaped) {
      const error = new UnsupportedServerError(name, shaped.unsupported);
      error.source = { client: source.client, file: source.file };
      skipped.push(error);
      continue;
    }
    if ("invalid" in shaped) {
      skipped.push(new UnsupportedServerError(name, `entry is not a server definition: ${shaped.invalid}`));
      continue;
    }
    const parsed = serverEntrySchema.safeParse(shaped.entry);
    if (!parsed.success) {
      skipped.push(new UnsupportedServerError(name, `entry is not a server definition: ${parsed.error.issues[0]?.message ?? "unknown"}`));
      continue;
    }
    const entry: { data: ServerEntry } = { data: parsed.data };
    if (shaped.fromEnvironment) entry.data[FROM_ENVIRONMENT] = shaped.fromEnvironment;
    try {
      if (entry.data.headersHelper !== undefined) {
        // Running it would mean executing a command from a config file to obtain credentials.
        throw new UnsupportedServerError(name, "`headersHelper` runs a command to produce headers, which this tool will not execute");
      }

      const transport = resolveTransport(name, entry.data, context);
      if (transport.type === "stdio" && entry.data.envFile !== undefined) {
        const expanded = expand(entry.data.envFile, context);
        if (expanded.refused.length > 0) throw refusedCredentials(name, expanded.refused);
        if (expanded.unresolved.length > 0) {
          throw new UnsupportedServerError(name, `envFile path contains unresolved placeholders: ${expanded.unresolved.join(", ")}`);
        }
        try {
          // Explicit `env` wins: it is the more specific statement of intent.
          const fromFile = await readEnvFile(resolve(context.workspaceFolder, expanded.value));
          // And `null` there takes a variable away, as VS Code applies it after the file.
          for (const [key, value] of Object.entries(entry.data.env ?? {})) if (value === null) delete fromFile[key];
          transport.envFile = { asWritten: entry.data.envFile, keys: Object.keys(fromFile).filter((key) => !Object.hasOwn(transport.env, key)) };
          transport.env = { ...fromFile, ...transport.env };
        } catch (error) {
          throw new UnsupportedServerError(name, `envFile ${expanded.value} could not be read: ${(error as Error).message}`);
        }
      }
      const server: ConfiguredServer = { name, source: { ...source }, transport };
      WRITTEN.set(server, { entry: entry.data, context });
      servers.push(server);
    } catch (error) {
      if (!(error instanceof UnsupportedServerError)) throw error;
      const written = writtenTransport(entry.data);
      if (written) error.transport = lockTransport({ name, source: { ...source }, transport: written });
      error.source = { client: source.client, file: source.file };
      skipped.push(error);
    }
  }
  return { servers, skipped };
}

/** `~/.claude.json` keeps project-scoped servers under the absolute project path. */
export async function parseClaudeJson(
  raw: unknown,
  projectRoot: string,
  source: Omit<ConfiguredSource, "scope">,
  context: ExpandContext,
): Promise<ParsedConfig> {
  const user = await parseServerMap(raw, "mcpServers", { ...source, scope: "user" }, context);
  const projects = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)["projects"] : undefined;
  const forProject = typeof projects === "object" && projects !== null ? (projects as Record<string, unknown>)[projectRoot] : undefined;
  const local: ParsedConfig = forProject ? await parseServerMap(forProject, "mcpServers", { ...source, scope: "local" }, context) : { servers: [], skipped: [] };

  return { servers: [...user.servers, ...local.servers], skipped: [...user.skipped, ...local.skipped] };
}

export const CLIENT_MAP_KEY: Record<ClientKind, MapKey> = {
  "claude-code": "mcpServers",
  "claude-desktop": "mcpServers",
  vscode: "servers",
  cursor: "mcpServers",
  copilot: "mcpServers",
  windsurf: "mcpServers",
  zed: "context_servers",
  codex: "mcp_servers",
  "gemini-cli": "mcpServers",
  "roo-code": "mcpServers",
  kiro: "mcpServers",
  "amazon-q": "mcpServers",
  cline: "mcpServers",
  devin: "mcpServers",
  antigravity: "mcpServers",
  generic: "mcpServers",
  manual: "mcpServers",
};

/** Whose placeholders each client's file holds: see `Dialect`. */
export const CLIENT_DIALECT: Record<ClientKind, Dialect> = {
  "claude-code": "default",
  "claude-desktop": "default",
  vscode: "default",
  cursor: "default",
  copilot: "default",
  windsurf: "default",
  zed: "none",
  codex: "none",
  "gemini-cli": "gemini-cli",
  "roo-code": "roo-code",
  kiro: "kiro",
  "amazon-q": "none",
  cline: "cline",
  devin: "devin",
  antigravity: "none",
  generic: "default",
  manual: "default",
};
