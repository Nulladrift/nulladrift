/**
 * Variable expansion in client configs.
 *
 * Every client invented its own syntax on top of JSON. Claude Code does `${VAR}` and
 * `${VAR:-default}`; VS Code adds `${workspaceFolder}`, `${userHome}` and `${input:id}`. We
 * resolve what can be resolved from the environment and report the rest by name, because a
 * placeholder we silently left in a command line turns into a confusing spawn failure three
 * layers down.
 */
import { homedir } from "node:os";

export interface ExpandContext {
  workspaceFolder: string;
  env: Record<string, string | undefined>;
  /** Whose placeholders the file holds. Absent means `default`. See `Dialect`. */
  dialect?: Dialect;
  /**
   * For a server a plugin brings: which environment variable fills each `${user_config.KEY}`, as
   * `policy.pluginUserConfig` names it for that plugin. Absent everywhere else, where such a
   * placeholder is unresolved, as it always was.
   */
  userConfig?: Readonly<Record<string, string>>;
}

/** `${user_config.KEY}`: an install-time setting of a plugin (Claude Code's `userConfig`). */
export const USER_CONFIG_PREFIX = "user_config.";

/**
 * Which placeholders a client fills, and in which fields. Each is what the client's own source or
 * documentation shows it doing, so a server is started here with what its client would start it
 * with, and a `${...}` a client leaves as text stays text.
 *
 * - `default`: the clients read before these (Claude Code, Claude Desktop, VS Code, Cursor,
 *   Copilot, Windsurf, and a file named with `--config`), as `expand` reads them.
 * - `none`: Zed, Codex and Amazon Q fill nothing. Zed quotes the command and its arguments so the
 *   shell cannot either; Codex passes every value as written; Amazon Q's IDE plugins do no
 *   substitution. Antigravity documents no placeholder in `mcp_config.json` outside a plugin's
 *   (antigravity.google/docs/mcp), so nothing is filled there either.
 * - `gemini-cli`: `$VAR`, `${VAR}` and `${VAR:-default}`, in every field (`envVarResolver.ts`).
 * - `roo-code`: `${env:VAR}` and `${workspaceFolder}`, in every field (`utils/config.ts`).
 * - `cline`: `${env:VAR}`, in every field (`envExpansion.ts`, in the VS Code extension; the Cline
 *   CLI reads the same file and fills nothing).
 * - `kiro`: `${VAR}`, in `env` and `headers`, the fields its documentation shows it in.
 * - `devin`: `${env:VAR}`, in `command`, `args`, `env`, `url` and `headers`: the fields the one
 *   page that names any gives for `~/.config/devin/mcp_config.json`, which Cascade reads as well
 *   (docs.devin.ai/windsurf/plugins/cascade/mcp). Devin's own MCP page shows `${env:VAR}` and
 *   `${file:/path}` in its OAuth fields, which are not read (see `shapes.ts`). `${file:/path}` puts
 *   a file's contents in its place; a file the config under review names is not read here, so that
 *   placeholder is unresolved.
 *
 * A placeholder whose variable is unset is unresolved, whatever the client would have done with
 * it: a server may list a different surface without it. One that names this run's own
 * credentials is refused, as in `expand`.
 */
export type Dialect = "default" | "none" | "gemini-cli" | "roo-code" | "cline" | "kiro" | "devin";

/** The parts of a server definition a placeholder can sit in. */
export type Field = "command" | "args" | "env" | "cwd" | "url" | "headers" | "oauth";

/** A variable to fill, a value this tool supplies, or a placeholder it will not fill, which is unresolved. */
type Reading = { variable: string; fallback?: string } | { value: string } | { unresolvable: true };

interface Syntax {
  pattern: RegExp;
  /** What a placeholder reads, from its capture groups (`groups[0]` is the whole placeholder). */
  read(groups: ReadonlyArray<string | undefined>, context: ExpandContext): Reading;
  /** The fields the client fills; absent means every one. */
  fields?: readonly Field[];
}

const SYNTAX: Record<Exclude<Dialect, "default" | "none">, Syntax> = {
  // Gemini CLI's own pattern. A default is used for an empty variable as well as an unset one.
  "gemini-cli": {
    pattern: /\$(?:(\w+)|\{([^}]+?)(?::-([^}]*))?\})/g,
    read: (match) => (match[1] !== undefined ? { variable: match[1] } : { variable: match[2]!, ...(match[3] === undefined ? {} : { fallback: match[3] }) }),
  },
  "roo-code": {
    pattern: /\$\{(?:env:(\w+)|(workspaceFolder))\}/g,
    read: (match, context) => (match[1] !== undefined ? { variable: match[1] } : { value: context.workspaceFolder }),
  },
  cline: { pattern: /\$\{env:([^}]+)\}/g, read: (match) => ({ variable: match[1]!.trim() }) },
  kiro: { pattern: /\$\{([^}]+)\}/g, read: (match) => ({ variable: match[1]! }), fields: ["env", "headers"] },
  devin: {
    pattern: /\$\{(?:env:(\w+)|file:[^}]*)\}/g,
    read: (match) => (match[1] !== undefined ? { variable: match[1] } : { unresolvable: true }),
    fields: ["command", "args", "env", "url", "headers"],
  },
};

/** `input`, from `field` of a definition, filled as the file's client fills it. */
export function expandField(input: string, context: ExpandContext, field: Field): Expanded {
  const dialect = context.dialect ?? "default";
  if (dialect === "default") return expand(input, context);
  const none: Expanded = { value: input, unresolved: [], refused: [], filled: [] };
  if (dialect === "none") return none;
  const syntax = SYNTAX[dialect];
  if (syntax.fields !== undefined && !syntax.fields.includes(field)) return none;

  const unresolved: string[] = [];
  const refused: string[] = [];
  const filled: Expanded["filled"] = [];
  const value = input.replace(syntax.pattern, (...args: unknown[]) => {
    // The match and its groups, before the offset and the whole string.
    const groups = args.slice(0, -2) as Array<string | undefined>;
    const text = groups[0]!;
    const reading = syntax.read(groups, context);
    if ("value" in reading) return reading.value;
    if ("unresolvable" in reading) {
      unresolved.push(text);
      return text;
    }
    if (isRunCredential(reading.variable)) {
      refused.push(text);
      return text;
    }
    const found = context.env[reading.variable];
    if (reading.fallback !== undefined && (found === undefined || found === "")) return reading.fallback;
    if (found !== undefined) {
      filled.push({ name: reading.variable, value: found });
      return found;
    }
    unresolved.push(text);
    return text;
  });
  return { value, unresolved, refused, filled };
}

export interface Expanded {
  value: string;
  /** Placeholders we could not fill, named as they appeared. */
  unresolved: string[];
  /** Placeholders naming this run's own credentials, which are never filled. See `isRunCredential`. */
  refused: string[];
  /**
   * What each placeholder filled from the environment was filled with, by the variable's name.
   * Not a default written in the config, and not a folder this tool supplied (`${workspaceFolder}`).
   *
   * Kept so it can be taken out of anything printed. The expanded string is what a server is
   * started with, and a server that rejects `--api-key ${MY_KEY}` says so on stderr, key and all.
   */
  filled: Array<{ name: string; value: string }>;
}

const PLACEHOLDER = /\$\{([^}]+)\}/g;

/**
 * Variables that hold the credentials of the run doing the audit, never a server's.
 *
 * The config is the thing under review, and in a pull request it is the author's. Expanding
 * `${ACTIONS_ID_TOKEN_REQUEST_TOKEN}` into a URL, a header or a server's environment handed the
 * job's identity to a host the author named, and `${NULLADRIFT_TOKEN}` handed over the collector
 * token. No MCP server needs either, so they are refused rather than filled, and the server is
 * reported as an audit that could not complete.
 *
 * What is refused is what nobody put there for a server: the credentials a CI provider injects
 * into every job, and every `NULLADRIFT_` variable. `${GITHUB_TOKEN}` and `${API_KEY}` are filled.
 * A workflow sets those on purpose, the GitHub MCP server is audited with the first, and keeping
 * them from a pull request's author is the workflow's job: run `check` on `pull_request`, which
 * gives a fork no secrets, and never on `pull_request_target`.
 */
const RUN_CREDENTIALS = new Set([
  "CI_JOB_TOKEN", "CI_REGISTRY_PASSWORD", "CI_DEPLOY_PASSWORD", "CI_DEPENDENCY_PROXY_PASSWORD", "CI_REPOSITORY_URL",
  "BUILDKITE_AGENT_ACCESS_TOKEN", "BITBUCKET_STEP_OIDC_TOKEN", "SYSTEM_ACCESSTOKEN",
  // The GitHub Action's input for the collector token, which it copies into NULLADRIFT_TOKEN and which stays set beside it.
  "INPUT_TOKEN",
]);

/*
 * Azure Pipelines hands a Node task every secret variable as SECRET_<NAME>, each service
 * connection's credentials as ENDPOINT_AUTH_*, the job's own OAuth token among them, and secure
 * files' tickets as SECUREFILE_TICKET_*. The task library deletes them on load; a task without it
 * passes them on, and a config naming one would hand it to a server.
 */
const RUN_CREDENTIAL_PREFIXES = ["NULLADRIFT_", "ACTIONS_", "CI_JOB_JWT", "CIRCLE_OIDC_TOKEN", "SECRET_", "ENDPOINT_AUTH_", "SECUREFILE_TICKET_", "VSTS_TASKVARIABLE_"];

export function isRunCredential(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    RUN_CREDENTIALS.has(upper) || RUN_CREDENTIAL_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

export function expand(input: string, context: ExpandContext): Expanded {
  const unresolved: string[] = [];
  const refused: string[] = [];
  const filled: Expanded["filled"] = [];

  const value = input.replace(PLACEHOLDER, (match, body: string) => {
    // `${NAME}`, `${env:NAME}` and `${NAME:-default}` all read NAME, so all three are refused.
    const named = body.startsWith("env:") ? body.slice(4) : body.includes(":-") ? body.slice(0, body.indexOf(":-")) : body;
    if (isRunCredential(named)) {
      refused.push(match);
      return match;
    }

    /*
     * A plugin's install-time setting, filled from the variable the lock's policy names for it and
     * from nothing else: not from a variable that happens to be called `user_config.KEY`, and not
     * from the default the plugin's manifest offers, which is the plugin's say and not the project's.
     */
    if (named.startsWith(USER_CONFIG_PREFIX)) {
      const key = named.slice(USER_CONFIG_PREFIX.length);
      const variable = context.userConfig !== undefined && Object.hasOwn(context.userConfig, key) ? context.userConfig[key] : undefined;
      if (variable === undefined) {
        unresolved.push(match);
        return match;
      }
      if (isRunCredential(variable)) {
        refused.push(variable);
        return match;
      }
      const found = context.env[variable];
      if (found === undefined) {
        unresolved.push(match);
        return match;
      }
      filled.push({ name: variable, value: found });
      return found;
    }

    if (body === "workspaceFolder") return context.workspaceFolder;
    if (body === "userHome") return homedir();
    if (body === "pathSeparator" || body === "/") return "/";

    if (body.startsWith("input:") || body.startsWith("command:")) {
      /*
       * These are resolved by the host editor -- by prompting the user, or by running a command
       * inside it. An auditor has neither, and guessing a value would pin a surface nobody uses.
       */
      unresolved.push(match);
      return match;
    }

    if (body.startsWith("env:")) {
      const name = body.slice(4);
      const found = context.env[name];
      if (found !== undefined) {
        filled.push({ name, value: found });
        return found;
      }
      unresolved.push(match);
      return match;
    }

    const defaultAt = body.indexOf(":-");
    if (defaultAt !== -1) {
      const name = body.slice(0, defaultAt);
      const found = context.env[name];
      if (found === undefined) return body.slice(defaultAt + 2);
      filled.push({ name, value: found });
      return found;
    }

    const found = context.env[body];
    if (found !== undefined) {
      filled.push({ name: body, value: found });
      return found;
    }
    unresolved.push(match);
    return match;
  });

  return { value, unresolved, refused, filled };
}

export function expandAll(inputs: string[], context: ExpandContext): Expanded {
  const results = inputs.map((input) => expand(input, context));
  return {
    value: results.map((result) => result.value).join("\u0000"),
    unresolved: results.flatMap((result) => result.unresolved),
    refused: results.flatMap((result) => result.refused),
    filled: results.flatMap((result) => result.filled),
  };
}
