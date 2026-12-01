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
 */
import { spawn } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { constants } from "node:os";
import { diffLockfiles, LOCKFILE_VERSION, redactArgs, redactCommand } from "@nulladrift/core";
import { expand } from "../config/expand";
import type { ConfiguredStdio } from "../config/types";
import { EXIT_INCOMPLETE } from "../lib/exit";
import { bold, dim, green, red, visibleControls, yellow } from "../lib/ui";
import { readLockfile } from "../lock/io";
import { recordsValue } from "../lock/launch";
import { referenceOf, resolveReference } from "../lock/provenance";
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

  if (!locked) {
    // Agreed to run unaudited: there is no artifact or launch record to compare.
    report.artifact = "none";
  } else if (options.provenance) {
    const started: ConfiguredStdio = { type: "stdio", command: options.command[0] ?? "", args: options.command.slice(1), env: {}, cwd: options.cwd };
    const reference = referenceOf(started, options.cwd);
    if (!reference) {
      report.artifact = "none";
    } else {
      const resolved = await resolveReference(reference, { timeoutMs: options.timeoutMs, fetch: options.fetch });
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
        for (const change of changes) add(change.kind, change.severity, change.summary);
      }
    }
  }

  const recorded = locked?.launch?.env ?? {};
  for (const [name, value] of Object.entries(options.env)) {
    if (value === undefined || value === "" || !injecting(name)) continue;
    const pinned = Object.hasOwn(recorded, name) ? recorded[name] : undefined;
    if (pinned !== undefined && expand(pinned, { workspaceFolder: options.cwd, env: options.env }).value === value) continue;
    add(
      "launch.env.injected",
      "medium",
      pinned === undefined
        ? `${name} is set to "${visibleControls(value)}" where the server starts, and the lock records no value for it; it decides what code the runtime loads, so set it in the server's config if it is meant to be there`
        : `${name} is "${visibleControls(value)}" where the server starts, and the lock records "${visibleControls(pinned)}"`,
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
    process.stderr.write(`  ${finding.severity} ${finding.kind}: ${finding.summary}\n`);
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

  // The client's stdio, handed straight on: nothing of the protocol passes through this process.
  const child = spawn(command, args, { stdio: "inherit", cwd: options.cwd, env: process.env, windowsHide: true });
  const exited = new Promise<number>((resolve) => {
    child.once("error", (error) => {
      process.stderr.write(`nulladrift run: could not start ${visibleControls(command)}: ${(error as NodeJS.ErrnoException).code ?? error.message}\n`);
      resolve(127);
    });
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1)));
  });
  const forward = (signal: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  for (const signal of FORWARDED) process.on(signal, forward);

  const server = options.server;
  const inspection = inspectLaunch({ server, command: options.command, lockPath: options.lockPath, cwd: options.cwd, env: process.env, provenance: options.provenance, timeoutMs: options.timeoutMs })
    .then(async (report) => {
      emit(report);
      // The command with literal credentials left out, as the lock would hold it.
      if (options.log) await appendFile(options.log, `${JSON.stringify({ ...report, command: [redactCommand(command), ...redactArgs(args)] })}\n`, "utf8");
    })
    .catch((error: unknown) => process.stderr.write(`nulladrift run: the comparison failed: ${visibleControls((error as Error).message ?? String(error))}\n`));

  const code = await exited;
  for (const signal of FORWARDED) process.off(signal, forward);
  // A report still waiting on a registry gets a moment to finish, not the server's shutdown held up.
  await Promise.race([inspection, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
  return code;
}
