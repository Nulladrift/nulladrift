import type { SandboxSetting } from "../plugins/measure";

/** Flags shared by the commands that talk to servers. */
export interface CommonOptions {
  projectRoot: string;
  lockPath: string;
  configFiles: string[];
  timeoutMs: number;
  allowUnreachable: boolean;
  /**
   * A server whose listing could not be read in full warns instead of failing. Off by default:
   * a check that passes over a surface it only partly saw is asserting something it does not know.
   */
  allowPartial?: boolean;
  format: "human" | "json" | "sarif" | "junit" | "code-quality";
  /**
   * Whether steering passages appear in SARIF. Off by default and deliberately a flag: a SARIF
   * result becomes a code-scanning alert, and an alert is a gate wherever a team requires zero
   * open alerts. A regular expression over prose should not acquire that by default.
   */
  sarifSteering?: boolean;
  /**
   * Post the findings onto the pull request being reviewed.
   *
   * Separate from `format`, because it is a delivery and not a rendering: a job usually wants
   * the human report in its log and the comment on the pull request, and making them exclusive
   * would mean choosing which of the two readers to serve.
   */
  comment?: boolean;
  /**
   * Whether to establish what each stdio server runs -- a registry lookup, or a file hash.
   *
   * On by default. Off for an air-gapped run, where every lookup would fail slowly and say so;
   * a pin the configuration names exactly is kept either way.
   */
  provenance?: boolean;
  /**
   * Whether to look up known advisories for the exact npm and PyPI releases the servers run, on
   * osv.dev. On by default; `--no-advisories` turns it off, as do `NULLADRIFT_ADVISORIES=off` and
   * `policy.advisories.lookup: false` in mcp.lock.
   */
  advisories?: boolean;
  /** For tests, which must never reach osv.dev: what the advisory lookup fetches with. */
  advisoryFetch?: typeof fetch;
  /** Read user-level client configs too (`--user-configs`). Their servers then go into the lock. */
  userConfigs?: boolean;
  /**
   * `--no-sandbox`: `init` and `review` start no plugin's own server in a sandbox, even with a
   * person at the terminal and Docker running.
   */
  noSandbox?: boolean;
  /** For tests: the sandbox `init` and `review` use, or why there is none, in place of deciding. */
  sandbox?: SandboxSetting;
  /**
   * `--start-servers`: `init` and `review` start the servers `mcp.lock` does not pin as they start
   * now without asking, which is how they run with no terminal. The commands are shown either way.
   */
  startServers?: boolean;
}
