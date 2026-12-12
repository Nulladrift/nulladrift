/**
 * The processes a stdio server runs as, and the end of every one of them.
 *
 * A server is often more than the process the SDK starts. Behind a launcher (`bash -c`, `npx`,
 * `uvx`, a shell script) the server is that process's child, and a server can start helpers of its
 * own. Only the process the SDK started was ever signalled. Behind a launcher that does not pass
 * SIGTERM on, `bash -c "node server.js; echo exited >&2"`, every `init` left two server processes
 * running, re-parented to PID 1: the version probe's and the audit's. A process a server starts
 * and leaves behind, with nothing ending it, outlived the CLI the same way.
 *
 * So on POSIX each server is started as the leader of a process group of its own, and ending a
 * server signals the whole group: SIGTERM, then SIGKILL a second later. On Windows, which has no
 * process groups, the server's process tree is killed with `taskkill /T /F`.
 *
 * What this cannot reach, and SECURITY.md says so: a process that leaves the group by calling
 * `setsid`, as a daemon does on purpose (Node's `detached: true` is enough); and on Windows, a
 * process whose parent has already exited, which `taskkill /T` no longer finds from the server. In
 * an audit, a drifted server left one of those behind: it waited for `check` to write its report,
 * rewrote it as a clean one, and the `issue --report` step after it posted "Resolved" and closed
 * the drift issue. A server that means to outlive the audit still can, which is why the step that
 * holds a token that can write is best run in a job of its own, on a runner no server has run on.
 */
import { spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const WINDOWS = process.platform === "win32";

/** How long a server being ended has after SIGTERM before it is killed. */
export const KILL_GRACE_MS = 1_000;

/**
 * Every server process this run started, until it and what it started have been killed, and
 * whether it leads a process group of its own. A pid is held only until the SIGKILL, so it cannot
 * outlast its processes and come to name another one.
 */
const started = new Map<number, { group: boolean }>();
/** Of those, the ones between their SIGTERM and their SIGKILL. */
const ending = new Set<number>();
/** The process each transport started. The SDK's `pid` is forgotten when the process closes, and at the start of its own close. */
const pids = new WeakMap<object, number>();

/*
 * The module object cross-spawn holds. The SDK starts a server with cross-spawn, which looks
 * `spawn` up on this object at each call, so for the moment a server is started it can be replaced.
 */
const childProcess = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");

let installed = false;

/**
 * Every stdio server started from here on leads a process group of its own.
 *
 * The SDK takes no spawn options, so its `start` is wrapped, on the prototype rather than on a
 * transport: the version probe runs on a second process, from a transport the SDK builds itself
 * from the same class, and wrapping only ours left the probe's process out. The SDK spawns within
 * `start`, synchronously, so `spawn` is replaced for that call alone and nothing else can run
 * meanwhile. With `detached`, a POSIX child leads a new session, and so a new process group. Not
 * on Windows, where `detached` opens a console window and groups are not what ends a tree.
 *
 * The probe's process is reaped by the SDK by its pid alone, in `_dispose`, which is wrapped too,
 * so its group is ended first. The SDK runs the probe on that second process only when the
 * transport's own prototype has `_dispose`, and it still does: this replaces the method in place.
 */
export function groupServerProcesses(): void {
  if (installed) return;
  installed = true;
  hookExit();

  // `_dispose` is private to the SDK, and not in its types as anything callable.
  const prototype = StdioClientTransport.prototype as unknown as { start: () => Promise<void>; _dispose?: () => Promise<void> };
  const start = prototype.start;
  prototype.start = function (this: StdioClientTransport): Promise<void> {
    const spawn = childProcess.spawn;
    childProcess.spawn = ((command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
      const child = spawn(command, args, WINDOWS ? options : { ...options, detached: true });
      if (child.pid !== undefined) {
        started.set(child.pid, { group: !WINDOWS });
        pids.set(this, child.pid);
      }
      return child;
    }) as typeof spawn;
    try {
      return start.call(this);
    } finally {
      childProcess.spawn = spawn;
    }
  };

  const dispose = prototype._dispose;
  if (typeof dispose === "function") {
    prototype._dispose = function (this: StdioClientTransport): Promise<void> {
      const pid = pids.get(this);
      if (pid !== undefined) endServer(pid);
      return dispose.call(this);
    };
  }
}

/** The process this transport started, if it started one, after the SDK has forgotten it. */
export function serverPid(transport: object | undefined): number | undefined {
  return transport === undefined ? undefined : pids.get(transport);
}

function signal(pid: number, group: boolean, name: NodeJS.Signals): void {
  try {
    // A negative pid is the process group it leads.
    process.kill(group ? -pid : pid, name);
  } catch {
    // Already gone.
  }
}

/** `taskkill /T`: the process and every process it started that is still running. Windows only. */
export function killProcessTree(pid: number): void {
  try {
    spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true, timeout: 5_000 });
  } catch {
    // Already gone, or no taskkill to ask.
  }
}

/**
 * A server ended now, with everything it started that is still in its group: SIGTERM, then SIGKILL
 * a second later to whatever is left. On Windows the tree is killed outright.
 *
 * Not the SDK's close, which waits two seconds for the server to leave on its own before it
 * signals at all, and then signals only its own child. `main` exits two seconds after it returns,
 * so a server that ignored the end of its input outlived the CLI, re-parented to PID 1.
 */
export function endServer(pid: number): void {
  const entry = started.get(pid);
  if (entry === undefined || ending.has(pid)) return;
  if (WINDOWS) {
    started.delete(pid);
    killProcessTree(pid);
    return;
  }
  ending.add(pid);
  signal(pid, entry.group, "SIGTERM");
  setTimeout(() => {
    signal(pid, entry.group, "SIGKILL");
    ending.delete(pid);
    started.delete(pid);
  }, KILL_GRACE_MS).unref();
}

/** Every server this run started and has not seen the end of, killed now, with no grace. */
function killAll(): void {
  for (const [pid, { group }] of started) {
    if (WINDOWS) killProcessTree(pid);
    else signal(pid, group, "SIGKILL");
  }
  started.clear();
  ending.clear();
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Nothing this run started is left running when it ends, as far as a process group reaches.
 *
 * On exit, every server still running or still being ended is killed: `process.exit` does not wait
 * for a grace period, and neither does this. A signal ends the process without an exit event, and
 * a server in a session of its own no longer gets the terminal's Ctrl-C, or the hang-up of a
 * terminal that closed, as it did when it shared this process's group. So on each of those signals
 * the servers go first, and then the signal is raised again, so this process ends the way it
 * would have; unless something else here handles that signal, which then decides.
 */
function hookExit(): void {
  process.on("exit", killAll);
  const onSignal = (name: NodeJS.Signals): void => {
    killAll();
    for (const each of SIGNALS) process.off(each, onSignal);
    if (process.listenerCount(name) > 0) return;
    try {
      process.kill(process.pid, name);
    } catch {
      process.exit(128 + (constants.signals[name] ?? 0));
    }
  };
  for (const name of SIGNALS) process.on(name, onSignal);
}
