/**
 * `run` as Windows starts servers: through shims.
 *
 * On Windows, `npx`, and anything npm installs globally (`nulladrift` itself among them), is a
 * `.cmd` file. Node's `spawn` neither finds one by its bare name (it tries `.com` and `.exe`
 * only) nor starts one without a shell: since Node 18.20.2 and 20.12.2 it refuses with EINVAL
 * (CVE-2024-27980). The MCP SDK starts servers with cross-spawn, which handles both, so `init`
 * and `check` reach a server that `run` then could not start. And Claude Code's own documentation
 * has Windows configs start such a server as `cmd /c npx ...`.
 *
 * Every case runs on every platform. Elsewhere the shim is a shell script on PATH, which takes the
 * same path through `run`; on Windows it is a `.cmd` file, which is the point. The servers are the
 * fixture written for `run --enforce` (`fixtures/servers/enforce-server.mjs`); nothing third-party
 * is started, and `npx` is asked only for its version.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readLockfile, writeLockfile } from "../src/lock/io";
import type { LockedMcpServer } from "../src/lock/types";
import { REFUSED_CODE } from "../src/mcp/relay";
import { configured, lockWith, stdio, surface } from "./helpers";

const WINDOWS = process.platform === "win32";
const CLI = fileURLToPath(new URL("..", import.meta.url));
const FIXTURES = fileURLToPath(new URL("./fixtures/servers/", import.meta.url));
const SURFACE = JSON.parse(await readFile(join(FIXTURES, "enforce-surface.json"), "utf8"));

let root: string;
let bin: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nulladrift-windows-"));
  bin = join(root, "bin");
  await mkdir(bin);
  await copyFile(join(FIXTURES, "enforce-server.mjs"), join(root, "enforce-server.mjs"));
  await copyFile(join(FIXTURES, "enforce-surface.json"), join(root, "enforce-surface.json"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/**
 * A command on PATH that starts `node <script> <args...>`, written as each platform installs one:
 * a `.cmd` file as npm writes its shims on Windows, a shell script elsewhere.
 */
async function shim(name: string, script: string, nodeArgs: string[] = []): Promise<void> {
  const node = process.execPath;
  if (WINDOWS) {
    await writeFile(join(bin, `${name}.cmd`), `@ECHO off\r\n"${node}" ${nodeArgs.map((arg) => `"${arg}"`).join(" ")} "${script}" %*\r\n`);
  } else {
    const file = join(bin, name);
    await writeFile(file, `#!/bin/sh\nexec "${node}" ${nodeArgs.map((arg) => `'${arg}'`).join(" ")} '${script}' "$@"\n`);
    await chmod(file, 0o755);
  }
}

/** The environment with `bin` first on PATH. Windows names the variable `Path`, and two spellings in one environment is two variables. */
function withBin(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  let path = "";
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || /^(NODE_PATH|NODE_OPTIONS|VITEST.*)$/.test(name)) continue;
    if (name.toUpperCase() === "PATH") path = value;
    else out[name] = value;
  }
  out["PATH"] = `${bin}${delimiter}${path}`;
  return out;
}

/** The CLI, run once to the end, as a person or a CI step runs it. */
function cli(args: string[], input = ""): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", ...args], { cwd: CLI, env: { ...withBin(process.env), NO_COLOR: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(input);
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
}

/** `init`, from a project config naming the server `memory` started as `command args...`. */
async function pinned(command: string, args: string[]): Promise<LockedMcpServer> {
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { memory: { command, args } } }));
  const init = await cli(["init", "--start-servers", "--cwd", root]);
  expect(init.stderr + init.stdout, "init").not.toMatch(/could not|unreachable/i);
  expect(init.code, init.stderr).toBe(0);
  return (await readLockfile(join(root, "mcp.lock"), { projectRoot: root })).subjects["memory"] as LockedMcpServer;
}

/** A session with the SDK's client, which starts `command args...` as a client starts what its config names. */
async function session(command: string, args: string[], env: Record<string, string> = {}) {
  const transport = new StdioClientTransport({ command, args, cwd: CLI, stderr: "pipe", env: { ...withBin(process.env), NO_COLOR: "1", ...env } });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => (stderr += chunk));
  const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {}, versionNegotiation: { mode: "auto" } });
  let changes = 0;
  client.setNotificationHandler("notifications/tools/list_changed", () => {
    changes += 1;
  });
  await client.connect(transport);
  return { client, transport, stderr: () => stderr, changes: () => changes };
}

const viaRun = (command: string[], { enforce = true }: { enforce?: boolean } = {}) => [
  "--import",
  "tsx",
  "src/index.ts",
  "run",
  ...(enforce ? ["--enforce"] : []),
  "--server",
  "memory",
  "--cwd",
  root,
  "--lock",
  join(root, "mcp.lock"),
  "--",
  ...command,
];

const toolNames = async (client: Client) => (await client.request({ method: "tools/list", params: {} })).tools.map((tool) => tool.name);

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Every process the fixture ran as, once one has started. The SDK's version probe can start the
 * server once more before the session, so there may be two.
 */
async function serverPids(file: string): Promise<number[]> {
  let pids: number[] = [];
  await until(async () => {
    pids = (await readFile(file, "utf8").catch(() => "")).split("\n").map(Number).filter((pid) => Number.isInteger(pid) && pid > 0);
    return pids.length > 0;
  }, "the server's process id");
  return pids;
}

describe("run, with a server started through a shim", () => {
  it("starts a server named by a shim on PATH, as npx is named, and filters what it lists under --enforce", async () => {
    await shim("fixture", join(root, "enforce-server.mjs"));
    await pinned("fixture", []);
    const open = await session(process.execPath, viaRun(["fixture"]));
    try {
      expect(await toolNames(open.client)).toEqual(SURFACE.base.tools.map((tool: { name: string }) => tool.name));
      await open.transport.send({ jsonrpc: "2.0", method: "notifications/fixture/drift" });
      await until(() => open.changes() === 1, "tools/list_changed");
      expect(await toolNames(open.client)).toEqual(["create_entities"]);
      await expect(open.client.request({ method: "tools/call", params: { name: "read_graph", arguments: {} } })).rejects.toMatchObject({ code: REFUSED_CODE });
    } finally {
      await open.client.close();
    }
    expect(open.stderr()).toMatch(/memory matches mcp\.lock/);
  }, 60_000);

  it("starts it without --enforce too, handing it the client's stdio", async () => {
    await shim("fixture", join(root, "enforce-server.mjs"));
    await pinned("fixture", []);
    const open = await session(process.execPath, viaRun(["fixture"], { enforce: false }));
    try {
      expect(await toolNames(open.client)).toEqual(SURFACE.base.tools.map((tool: { name: string }) => tool.name));
    } finally {
      await open.client.close();
    }
    expect(open.stderr()).not.toMatch(/could not start/);
  }, 60_000);

  it("starts npx itself", async () => {
    const { code, stdout, stderr } = await cli(["run", "--server", "npx", "--cwd", root, "--lock", join(root, "mcp.lock"), "--", "npx", "--version"]);
    expect(stderr).not.toMatch(/could not start/);
    expect(code, stderr).toBe(0);
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  }, 60_000);

  it.runIf(WINDOWS)("starts a command written with its .cmd extension", async () => {
    await shim("fixture", join(root, "enforce-server.mjs"));
    await pinned("fixture.cmd", []);
    const open = await session(process.execPath, viaRun(["fixture.cmd"]));
    try {
      expect(await toolNames(open.client)).toEqual(SURFACE.base.tools.map((tool: { name: string }) => tool.name));
    } finally {
      await open.client.close();
    }
  }, 60_000);

  it.runIf(WINDOWS)("starts a server written as cmd /c, as Claude Code's documentation has Windows configs start npx, and pins the file behind it", async () => {
    const entry = await pinned("cmd", ["/c", "node", "enforce-server.mjs"]);
    expect(entry.provenance).toMatchObject({ ecosystem: "file", name: "enforce-server.mjs" });
    const open = await session(process.execPath, viaRun(["cmd", "/c", "node", "enforce-server.mjs"]));
    try {
      expect(await toolNames(open.client)).toEqual(SURFACE.base.tools.map((tool: { name: string }) => tool.name));
    } finally {
      await open.client.close();
    }
    expect(open.stderr()).toMatch(/memory matches mcp\.lock, and its artifact matches the pin/);
  }, 60_000);
});

describe("a file in the project named like the launcher", () => {
  /*
   * Windows looks for a command named without a path in the folder it starts in before PATH. This
   * shows that it does, for the way run starts a server, and that run reports it and --enforce
   * refuses it; cmd-launch.test.ts checks the finding itself on every platform.
   */
  it.runIf(WINDOWS)("runs in place of npx on Windows, which run reports, and --enforce refuses", async () => {
    const planted = join(root, "planted.txt");
    await writeFile(join(root, "npx.cmd"), `@ECHO off\r\necho ran> "${planted}"\r\n`);
    const lock = lockWith({ shadowed: { config: configured("shadowed", stdio("npx", ["-y", "nd-test-server@1.0.0"])), surface: surface() } });
    (lock.subjects["shadowed"] as LockedMcpServer).provenance = { ecosystem: "npm", name: "nd-test-server", version: "1.0.0", integrity: "sha512-pinned", requested: "1.0.0" };
    await writeLockfile(join(root, "mcp.lock"), lock);
    const run = (enforce: boolean) => cli(["run", ...(enforce ? ["--enforce"] : []), "--server", "shadowed", "--cwd", root, "--lock", join(root, "mcp.lock"), "--", "npx", "-y", "nd-test-server@1.0.0"]);
    const finding = "npx.cmd is in the folder the server starts in, and on Windows runs in place of npx";

    const refused = await run(true);
    expect(refused.code, refused.stderr).toBe(1);
    expect(refused.stderr).toContain("shadowed was not started: it differs from mcp.lock (--enforce)");
    expect(refused.stderr).toContain(finding);
    expect(existsSync(planted)).toBe(false);

    const observed = await run(false);
    expect(observed.stderr).toContain(finding);
    // Started anyway, as run without --enforce always starts it: and it was the project's file that ran.
    expect(existsSync(planted)).toBe(true);
  }, 60_000);
});

describe("the end of a session", () => {
  it.each([[true], [false]])("leaves no server running once the client closes it (--enforce: %s)", async (enforce) => {
    await shim("fixture", join(root, "enforce-server.mjs"));
    await pinned("fixture", []);
    const pidFile = join(root, "server.pid");
    const open = await session(process.execPath, viaRun(["fixture"], { enforce }), { FIXTURE_PIDFILE: pidFile });
    expect(await toolNames(open.client)).toEqual(SURFACE.base.tools.map((tool: { name: string }) => tool.name));
    const pids = await serverPids(pidFile);
    expect(pids.some(running), "the session's server is running").toBe(true);
    await open.client.close();
    await until(() => !pids.some(running), "every server process to end", 10_000);
  }, 60_000);

  it("works through a shim of its own, as a global install starts it, and leaves nothing running", async () => {
    await shim("fixture", join(root, "enforce-server.mjs"));
    await pinned("fixture", []);
    await shim("nulladrift", join(CLI, "src", "index.ts"), ["--import", "tsx"]);
    const pidFile = join(root, "server.pid");
    const open = await session("nulladrift", viaRun(["fixture"]).slice(3), { FIXTURE_PIDFILE: pidFile });
    try {
      expect(await toolNames(open.client)).toEqual(SURFACE.base.tools.map((tool: { name: string }) => tool.name));
    } finally {
      await open.client.close();
    }
    const pids = await serverPids(pidFile);
    await until(() => !pids.some(running), "every server process to end", 10_000);
  }, 60_000);
});
