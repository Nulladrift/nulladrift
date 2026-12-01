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
