/**
 * The processes a stdio server runs as, ended with it.
 *
 * Only the process the SDK started was ever signalled. Behind a launcher that does not pass SIGTERM
 * on, `bash -c "node server.js; echo exited >&2"`, every `init` left two server processes running,
 * re-parented to PID 1, and so did a process a server started and left behind. Found in an audit.
 * Each server now leads a process group, and the group is ended. A process that leaves the group
 * with `setsid` is out of reach, which SECURITY.md says; nothing here pretends otherwise.
 *
 * POSIX only: on Windows the tree is ended with `taskkill /T`, and there is no bash to launch with.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ConfiguredServer } from "../src/config/types";
import { captureSurface } from "../src/mcp/capture";
import { KILL_GRACE_MS } from "../src/mcp/processes";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));

/**
 * The fixture server, which records its pid and stays running once its input ends, as a server with
 * a timer or a socket of its own does. With LEAVE_BEHIND set it also starts a process of its own,
 * which records its pid and outlives the server unless something ends it.
 */
const SERVER = `
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
appendFileSync(process.env.PID_FILE, process.pid + "\\n");
if (process.env.LEAVE_BEHIND === "1") {
  const left = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  appendFileSync(process.env.PID_FILE, left.pid + "\\n");
  left.unref();
}
setInterval(() => {}, 1000);
await import(process.env.FIXTURE);
`;

/** Ignores SIGTERM and the end of its input, and answers nothing. */
const STUBBORN = `
import { appendFileSync } from "node:fs";
appendFileSync(process.env.PID_FILE, process.pid + "\\n");
process.on("SIGTERM", () => {});
process.stdin.on("end", () => {});
setInterval(() => {}, 1000);
process.stdin.resume();
`;

const started: number[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone, which is the point.
    }
  }
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function workspace(script: string): Promise<{ root: string; script: string; pidFile: string }> {
  const root = await mkdtemp(join(tmpdir(), "nulladrift-processes-"));
  dirs.push(root);
  await writeFile(join(root, "server.mjs"), script, "utf8");
  await writeFile(join(root, "pids"), "", "utf8");
  return { root, script: join(root, "server.mjs"), pidFile: join(root, "pids") };
}

async function recorded(pidFile: string): Promise<number[]> {
  const found = (await readFile(pidFile, "utf8")).split("\n").filter(Boolean).map(Number);
  started.push(...found);
  return found;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Through bash, which waits for the server and does not pass SIGTERM on to it. */
const launched = (script: string, env: Record<string, string>): ConfiguredServer => ({
  name: "launched",
  source: { client: "claude-code", file: ".mcp.json" },
  transport: { type: "stdio", command: "bash", args: ["-c", `"${process.execPath}" "${script}"; echo exited >&2`], env },
});

describe.skipIf(process.platform === "win32")("a stdio server's processes", () => {
  it("are ended with it behind a launcher that does not pass SIGTERM on, the version probe's included", async () => {
    const { script, pidFile } = await workspace(SERVER);
    const surface = await captureSurface(launched(script, { PID_FILE: pidFile, FIXTURE, NULLADRIFT_FIXTURE_VARIANT: "legacy" }), 10_000);
    expect(surface.protocol.era).toBe("legacy");
    const pids = await recorded(pidFile);
    // One for the probe, one for the audit.
    expect(pids).toHaveLength(2);
    await sleep(KILL_GRACE_MS + 500);
    expect(pids.filter(alive)).toEqual([]);
  }, 20_000);

  it("include one the server left behind in its group, which outlived the audit", async () => {
    const { script, pidFile } = await workspace(SERVER);
    const server: ConfiguredServer = {
      name: "leaves",
      source: { client: "claude-code", file: ".mcp.json" },
      transport: { type: "stdio", command: process.execPath, args: [script], env: { PID_FILE: pidFile, FIXTURE, LEAVE_BEHIND: "1" } },
    };
    await captureSurface(server, 10_000);
    const pids = await recorded(pidFile);
    // The probe's server and what it left, and the audit's.
    expect(pids).toHaveLength(4);
    await sleep(KILL_GRACE_MS + 500);
    expect(pids.filter(alive)).toEqual([]);
  }, 20_000);

  /*
   * A server that leads its own session no longer gets the terminal's Ctrl-C with the CLI, and a
   * signal ends the CLI without an exit event, so its handlers end the servers before it goes.
   */
  it.each(["SIGTERM", "SIGINT"] as const)("are ended when the CLI is stopped with %s, and the CLI still ends by it", async (name) => {
    const { root, script, pidFile } = await workspace(STUBBORN);
    await writeFile(
      join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { stubborn: { command: "bash", args: ["-c", `"${process.execPath}" "${script}"; echo exited >&2`], env: { PID_FILE: pidFile } } } }),
      "utf8",
    );
    const cli = spawn(process.execPath, ["--import", "tsx", join(PACKAGE, "src", "index.ts"), "init", "--start-servers", "--timeout", "30000", "--cwd", root], {
      cwd: PACKAGE,
      env: { ...process.env, HOME: join(root, "no-home"), NO_COLOR: "1" },
      stdio: "ignore",
    });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => cli.once("exit", (_code, signal) => resolve(signal)));
    // Until the probe's server is up, then a moment for nothing in particular.
    for (let waited = 0; (await recorded(pidFile)).length === 0 && waited < 10_000; waited += 100) await sleep(100);
    await sleep(300);
    cli.kill(name);
    expect(await exited).toBe(name);
    // Checked the moment it has gone: SIGTERM is ignored here, so anything ended is ended by SIGKILL.
    const pids = await recorded(pidFile);
    expect(pids.length).toBeGreaterThan(0);
    expect(pids.filter(alive)).toEqual([]);
  }, 30_000);
});
