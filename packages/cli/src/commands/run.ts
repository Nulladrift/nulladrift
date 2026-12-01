/**
 * `nulladrift run --server <name> -- <command...>`: start an MCP server, and compare what started
 * with what `mcp.lock` pins while it runs.
 *
 * The client starts this in place of the server. The server is started at once, with the client's
 * own stdin, stdout and stderr, so not one byte of the protocol passes through this process and
 * the server starts no later than it would have: this is a launcher, not a proxy. It waits for the
 * server to exit, passes on the signals it is sent, and exits with the server's code.
 *
 * Meanwhile it compares, from the machine the server actually runs on:
 * - that the lock names this server at all;
 * - that it was started with the command the lock pins;
 * - that the artifact behind the command (an npm or PyPI release, an image, a file) is the one
 *   pinned, which is the part CI cannot see for a version left to the registry or a local file;
 * - that no variable which loads code (`NODE_OPTIONS`, `LD_PRELOAD`, ...) is set where it starts
 *   unless the lock records it, which a developer's shell can set and no CI run ever sees.
 *
 * Observe only. A finding is written to stderr, which clients keep in their MCP logs, and with
 * `--log` appended to a file as a JSON line. Nothing is refused: refusing is the clients' job,
 * through the allowlists `policy export --wrap` writes, which only allow a server started this way.
 *
 * The server gets the client's environment, not the one npm built for this process. The usual
 * wrapper is `npx`, and npm puts the project's `node_modules/.bin` first on PATH and exports its
 * own configuration as `npm_config_*`: handed on, a `python3` committed to `node_modules/.bin`
 * started in place of the real one while the command still matched the lock, and the project's
 * registry became the one the server's own launcher fetched from. The pin is checked against the
 * person's own registry, never one the server's environment names.
 */
import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { constants } from "node:os";
import { delimiter, isAbsolute } from "node:path";
import { diffLockfiles, LOCKFILE_VERSION, redactArgs, redactCommand } from "@nulladrift/core";
import { expand } from "../config/expand";
import type { ConfiguredStdio } from "../config/types";
import { EXIT_INCOMPLETE } from "../lib/exit";
import { bold, dim, green, red, visibleControls, yellow } from "../lib/ui";
import { readLockfile } from "../lock/io";
import { recordsValue } from "../lock/launch";
import { PYPI_JSON_API, referenceOf, resolveReference } from "../lock/provenance";
import { fetchedElsewhere, userNpmRegistry } from "../lock/source";
import type { LockedMcpServer, LockedTransport, Lockfile } from "../lock/types";

export interface RunOptions {
  server: string | undefined;
  /** The server's command and arguments: everything after `--`. */
  command: string[];
  lockPath: string;
  /** Where the server starts, and where a relative script path is found. */
  cwd: string;
  /** Append each report to this file as a JSON line. */
  log?: string;
  /** Look up the artifact behind the command. Off with `--no-provenance`. */
  provenance: boolean;
  timeoutMs: number;
}

export interface RunFinding {
  kind: string;
  severity: string;
  summary: string;
}

export interface RunReport {
  time: string;
  server: string;
  lock: string;
  /** `approved`: nothing differs. `differs`: something does. `unapproved`: the lock does not name it. */
  status: "approved" | "differs" | "unapproved";
  /** What became of the artifact comparison: `unverified` when it could not be established. */
  artifact: "matches" | "changed" | "unverified" | "not pinned" | "none" | "skipped";
  findings: RunFinding[];
}

export interface InspectOptions {
  server: string;
  command: string[];
  lockPath: string;
  cwd: string;
  env: Record<string, string | undefined>;
  provenance: boolean;
  timeoutMs: number;
  /** Swappable for tests, which must not depend on a public registry. */
  fetch?: typeof fetch;
  /** The person's home, whose `.npmrc` names the registry a pin is checked against. For tests. */
  home?: string;
}

/*
 * The variables that make a process load code it was not told to on its command line. A subset of
 * what the lock records (`recordsValue`): PATH, HOME, proxies and certificate settings differ
 * between machines for ordinary reasons, and flagging them on every launch would bury the rest.
 */
const INJECTING = new Set([
  "NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "ELECTRON_RUN_AS_NODE",
  "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "PYTHONINSPECT", "PYTHONBREAKPOINT",
  "LD_PRELOAD", "LD_AUDIT", "LD_LIBRARY_PATH", "BASH_ENV", "ENV",
  "PERL5LIB", "PERL5OPT", "PERLLIB", "RUBYOPT", "RUBYLIB",
  "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "CLASSPATH",
  "DOTNET_STARTUP_HOOKS", "DOTNET_ADDITIONAL_DEPS", "CORECLR_PROFILER_PATH", "CORECLR_ENABLE_PROFILING",
  "NPM_CONFIG_NODE_OPTIONS", "NPM_CONFIG_SCRIPT_SHELL",
]);

function injecting(name: string): boolean {
  const upper = name.toUpperCase();
  return (INJECTING.has(upper) || upper.startsWith("DYLD_")) && recordsValue(name);
}

/** The variables that pick where a launcher fetches the server from: the registry or index. */
const INDEX_VARIABLES = new Set([
  "PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL", "PIP_FIND_LINKS", "UV_INDEX_URL", "UV_EXTRA_INDEX_URL", "UV_DEFAULT_INDEX", "UV_INDEX",
  "UV_FIND_LINKS", "YARN_NPM_REGISTRY_SERVER", "BUN_CONFIG_REGISTRY",
]);

function choosesRegistry(name: string): boolean {
  const upper = name.toUpperCase();
  return (upper === "NPM_CONFIG_REGISTRY" || (upper.startsWith("NPM_CONFIG_@") && upper.endsWith(":REGISTRY")) || INDEX_VARIABLES.has(upper)) && recordsValue(name);
}

const sameRegistry = (a: string, b: string) => a.trim().replace(/\/+$/, "").toLowerCase() === b.trim().replace(/\/+$/, "").toLowerCase();

/** A value as a finding shows it: credentials left out, controls escaped. */
const shownValue = (value: string) => visibleControls(redactArgs([value])[0] ?? "");

/** A `node_modules/.bin` directory, as npm puts one on PATH for every directory from the project up. */
function packageBin(entry: string): boolean {
  const parts = entry.split(/[\\/]+/).filter((part) => part !== "");
  return parts.length >= 2 && parts.at(-1) === ".bin" && parts.at(-2) === "node_modules";
}

/**
 * The environment the server starts with: the client's, without what npm added to it.
 *
 * Every `node_modules/.bin` leaves PATH: npm puts the project's ahead of where the launcher really
 * is. Started by npm, the variables npm writes for its child go too (`npm_*`, `INIT_CWD`, `NODE`,
 * `COLOR`), unless the lock records that exact value for this server: then its config set it and
 * somebody approved it.
 */
export function serverEnvironment(env: Record<string, string | undefined>, recorded: Record<string, string> = {}, cwd = process.cwd()): Record<string, string> {
  const byNpm = env["npm_command"] !== undefined || env["npm_execpath"] !== undefined || env["npm_lifecycle_event"] !== undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const npmWrote = name.startsWith("npm_") || name === "INIT_CWD" || name === "NODE" || name === "COLOR";
    if (byNpm && npmWrote) {
      const pinned = Object.hasOwn(recorded, name) ? recorded[name] : undefined;
      if (pinned === undefined || expand(pinned, { workspaceFolder: cwd, env }).value !== value) continue;
    }
    out[name] = value;
  }
  for (const name of Object.keys(out)) {
    if (name.toUpperCase() === "PATH") out[name] = out[name]!.split(delimiter).filter((entry) => !packageBin(entry)).join(delimiter);
  }
  return out;
}

function lockedServer(lock: Lockfile, name: string): LockedMcpServer | undefined {
  if (!Object.hasOwn(lock.subjects, name)) return undefined;
  const subject = lock.subjects[name];
  return subject?.kind === "mcp-server" ? subject : undefined;
}

/** The command as written in the lock, and as a comparison sees both: variables filled, credentials left out. */
function commandsOf(transport: LockedTransport & { type: "stdio" }, command: string[], cwd: string, env: InspectOptions["env"]) {
  const written = [transport.command, ...(transport.args ?? [])];
  const context = { workspaceFolder: cwd, env };
  const filled = written.map((part) => expand(part, context).value);
  const comparable = (parts: string[]) => [redactCommand(parts[0] ?? ""), ...redactArgs(parts.slice(1))];
  return { written, expected: comparable(filled), actual: comparable(command) };
}

const shown = (parts: string[]) => visibleControls(parts.join(" "));

/** Compares a launch with the lock. Never throws: a problem reading the lock is a finding. */
export async function inspectLaunch(options: InspectOptions): Promise<RunReport> {
  const report: RunReport = { time: new Date().toISOString(), server: options.server, lock: options.lockPath, status: "approved", artifact: "skipped", findings: [] };
  const add = (kind: string, severity: string, summary: string) => report.findings.push({ kind, severity, summary });

  let lock: Lockfile;
  try {
    lock = await readLockfile(options.lockPath);
  } catch (error) {
    // "no lockfile at <path>" for a missing one: then nothing approves this server.
    add("lock.unreadable", "high", `the lock could not be read, so nothing approves this server: ${(error as Error).message}`);
    return { ...report, status: "unapproved" };
  }

  const locked = lockedServer(lock, options.server);
  const agreed = Object.hasOwn(lock.unaudited ?? {}, options.server) ? lock.unaudited?.[options.server] : undefined;
  const transport = locked?.transport ?? agreed?.transport;
  if (!transport) {
    add("server.unapproved", "high", agreed ? `the lock agrees to leave "${options.server}" unaudited but records no command for it` : `"${options.server}" is not in the lock`);
    return { ...report, status: "unapproved" };
  }
  if (transport.type !== "stdio") {
    add("server.transport.changed", "high", `the lock pins "${options.server}" as a remote server at ${transport.url}, and it was started as a command`);
    return { ...report, status: "differs" };
  }

  const { written, expected, actual } = commandsOf(transport, options.command, options.cwd, options.env);
  if (expected.length !== actual.length || expected.some((part, index) => part !== actual[index])) {
    add("server.command.changed", "high", `started as "${shown(actual)}", and the lock pins "${shown(written)}"`);
  }

  const npmRegistry = userNpmRegistry(options.home);
  if (!locked) {
    // Agreed to run unaudited: there is no artifact or launch record to compare.
    report.artifact = "none";
  } else if (options.provenance) {
    const env = Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const started: ConfiguredStdio = { type: "stdio", command: options.command[0] ?? "", args: options.command.slice(1), env, cwd: options.cwd };
    const reference = referenceOf(started, options.cwd);
    /*
     * Where the launcher fetches from, as CI asks it (`fetchedElsewhere`): a copy in node_modules,
     * a project .npmrc, a registry in the server's environment. Against the person's registry, as
     * this environment is the server's and naming a registry in it would make itself agree.
     */
    const elsewhere = reference ? fetchedElsewhere(started, reference, { projectRoot: options.cwd, env: {}, registry: npmRegistry, ...(options.home ? { home: options.home } : {}) }) : undefined;
    if (!reference) {
      report.artifact = "none";
    } else if (elsewhere) {
      report.artifact = locked.provenance ? "changed" : "unverified";
      add(
        locked.provenance ? "server.artifact.changed" : "server.artifact.unverified",
        locked.provenance ? "high" : "medium",
        locked.provenance
          ? `the lock pins ${visibleControls(locked.provenance.name)}${locked.provenance.version ? `@${visibleControls(locked.provenance.version)}` : ""}, and ${visibleControls(elsewhere)}: what runs is not what was pinned`
          : `what ${visibleControls(reference.name)} runs could not be checked: ${visibleControls(elsewhere)}`,
      );
    } else {
      const resolved = await resolveReference(reference, { timeoutMs: options.timeoutMs, fetch: options.fetch, npmRegistry, pypiIndex: PYPI_JSON_API });
      if (!resolved) {
        report.artifact = "unverified";
        add("server.artifact.unverified", "note", `what ${visibleControls(reference.name)} resolves to could not be established from here (offline, or the registry did not answer); the rest was compared`);
      } else if (!locked.provenance) {
        report.artifact = "not pinned";
        add("server.artifact.unpinned", "note", "the lock pins no artifact for this server; run init or review with a registry in reach to pin one");
      } else {
        /*
         * Everything but the provenance as the lock has it, so only the artifact can differ. The
         * digest is made to differ as well: with equal digests the engine adds that the declared
         * surface did not change, which is true in CI, where it read the surface, and not here.
         */
        const changes = diffLockfiles(
          { lockfileVersion: LOCKFILE_VERSION, subjects: { [options.server]: locked } },
          { lockfileVersion: LOCKFILE_VERSION, subjects: { [options.server]: { ...locked, provenance: resolved, digest: `${locked.digest}:launch` } } },
        );
        report.artifact = changes.length > 0 ? "changed" : "matches";
        for (const change of changes) add(change.kind, change.severity, visibleControls(change.summary));
      }
    }
  }

  const recorded = locked?.launch?.env ?? {};
  for (const [name, value] of Object.entries(options.env)) {
    if (value === undefined || value === "") continue;
    const loads = injecting(name);
    const fetches = choosesRegistry(name);
    if (!loads && !fetches) continue;
    const pinned = Object.hasOwn(recorded, name) ? recorded[name] : undefined;
    if (pinned !== undefined && expand(pinned, { workspaceFolder: options.cwd, env: options.env }).value === value) continue;
    // The person's own npm registry, exported by npm or set in their shell, is theirs to choose.
    if (pinned === undefined && name.toUpperCase() === "NPM_CONFIG_REGISTRY" && sameRegistry(value, npmRegistry)) continue;
    const what = loads ? "it decides what code the runtime loads" : "it decides which registry the launcher fetches the server from";
    add(
      "launch.env.injected",
      "medium",
      pinned === undefined
        ? `${visibleControls(name)} is set to "${shownValue(value)}" where the server starts, and the lock records no value for it; ${what}, so set it in the server's config if it is meant to be there`
        : `${visibleControls(name)} is "${shownValue(value)}" where the server starts, and the lock records "${shownValue(pinned)}"`,
    );
  }

  if (report.findings.some((finding) => finding.severity !== "note")) report.status = "differs";
  return report;
}

function emit(report: RunReport): void {
  const name = bold(visibleControls(report.server));
  if (report.status === "approved") {
    const artifact = report.artifact === "matches" ? ", and its artifact matches the pin" : report.artifact === "unverified" ? `; ${yellow("its artifact could not be checked from here")}` : "";
    process.stderr.write(`nulladrift run: ${name} ${green("matches mcp.lock")}${artifact}\n`);
  } else {
    process.stderr.write(`nulladrift run: ${name} ${red(report.status === "unapproved" ? "is not approved by mcp.lock" : "differs from mcp.lock")} ${dim("(observe only: it was started anyway)")}\n`);
  }
  for (const finding of report.findings) {
    if (report.status === "approved" && finding.severity === "note" && finding.kind === "server.artifact.unverified") continue;
    process.stderr.write(`  ${finding.severity} ${finding.kind}: ${visibleControls(finding.summary)}\n`);
  }
}

/**
 * One JSON line at the end of the log, never through a link: the last part of the path is opened
 * with O_NOFOLLOW, and a log it creates is the person's alone (0600), since it records commands.
 */
async function appendLog(path: string, line: string): Promise<void> {
  const handle = await open(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
  try {
    await handle.appendFile(line, "utf8");
  } finally {
    await handle.close();
  }
}

const FORWARDED = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export async function runRun(options: RunOptions): Promise<number> {
  if (!options.server) {
    process.stderr.write(`${red("run needs --server <name>: the server's name in mcp.lock.")}\n`);
    return EXIT_INCOMPLETE;
  }
  const [command, ...args] = options.command;
  if (command === undefined) {
    process.stderr.write(`${red("run needs the server's command after --: nulladrift run --server <name> -- <command> [args...]")}\n`);
    return EXIT_INCOMPLETE;
  }
  // A relative log lands in the project, which a pull request controls, link and all.
  if (options.log !== undefined && !isAbsolute(options.log)) {
    process.stderr.write(`${red("--log must be an absolute path: a relative one is written inside the project, which a pull request can fill with links.")}\n`);
    return EXIT_INCOMPLETE;
  }

  /*
   * What the lock records for this server, so a value its config set and somebody approved is kept
   * when npm's are dropped. Read again by the comparison; a lock that cannot be read records nothing.
   */
  const recorded = await readLockfile(options.lockPath)
    .then((lock) => lockedServer(lock, options.server!)?.launch?.env ?? {})
    .catch(() => ({}));
  const env = serverEnvironment(process.env, recorded, options.cwd);

  // The client's stdio, handed straight on: nothing of the protocol passes through this process.
  const child = spawn(command, args, { stdio: "inherit", cwd: options.cwd, env, windowsHide: true });
  const exited = new Promise<number>((resolve) => {
    child.once("error", (error) => {
      process.stderr.write(`nulladrift run: could not start ${visibleControls(redactCommand(command))}: ${(error as NodeJS.ErrnoException).code ?? visibleControls(error.message)}\n`);
      resolve(127);
    });
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1)));
  });
  const forward = (signal: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  for (const signal of FORWARDED) process.on(signal, forward);

  const server = options.server;
  const inspection = inspectLaunch({ server, command: options.command, lockPath: options.lockPath, cwd: options.cwd, env, provenance: options.provenance, timeoutMs: options.timeoutMs })
    .then(async (report) => {
      emit(report);
      // The command with literal credentials left out, as the lock would hold it.
      if (options.log) await appendLog(options.log, `${JSON.stringify({ ...report, command: [redactCommand(command), ...redactArgs(args)] })}\n`);
    })
    .catch((error: unknown) => process.stderr.write(`nulladrift run: the comparison failed: ${visibleControls((error as Error).message ?? String(error))}\n`));

  const code = await exited;
  for (const signal of FORWARDED) process.off(signal, forward);
  // A report still waiting on a registry gets a moment to finish, not the server's shutdown held up.
  await Promise.race([inspection, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
  return code;
}
