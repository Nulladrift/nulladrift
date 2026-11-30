/**
 * `nulladrift run`: what it compares, and that it stays out of the server's way.
 *
 * The comparison is tested in-process against locks built the way `init` builds them. The launch
 * itself is tested as a real process, because the property that matters -- the server gets the
 * client's own stdin and stdout, its exit code, and its signals -- only exists between processes.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectLaunch, type InspectOptions } from "../src/commands/run";
import { writeLockfile } from "../src/lock/io";
import { referenceOf, resolveReference } from "../src/lock/provenance";
import type { LockedMcpServer, Lockfile } from "../src/lock/types";
import { configured, lockWith, stdio, surface } from "./helpers";

const CLI = fileURLToPath(new URL("..", import.meta.url));
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nulladrift-run-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const SERVER_JS = "process.stdin.pipe(process.stdout);\n";

/** A lock with one server, started as `command args`, its artifact pinned as `init` would pin it. */
async function lockFor(name: string, command: string, args: string[], pin = true): Promise<Lockfile> {
  const lock = lockWith({ [name]: { config: configured(name, stdio(command, args)), surface: surface() } });
  if (pin) {
    const reference = referenceOf({ type: "stdio", command, args, env: {}, cwd: root }, root);
    const provenance = reference ? await resolveReference(reference) : undefined;
    if (provenance) (lock.subjects[name] as LockedMcpServer).provenance = provenance;
  }
  await writeLockfile(join(root, "mcp.lock"), lock);
  return lock;
}

const inspect = (fields: Partial<InspectOptions> & { command: string[] }) =>
  inspectLaunch({ server: "local", lockPath: join(root, "mcp.lock"), cwd: root, env: {}, provenance: true, timeoutMs: 2_000, ...fields });

describe("what run compares", () => {
  it("passes a server started exactly as pinned, with its file unchanged", async () => {
    await writeFile(join(root, "server.mjs"), SERVER_JS);
    await lockFor("local", "node", ["server.mjs"]);
    const report = await inspect({ command: ["node", "server.mjs"] });
    expect(report).toMatchObject({ status: "approved", artifact: "matches", findings: [] });
  });

  it("reports a script edited since it was pinned, which CI never sees on a laptop", async () => {
    await writeFile(join(root, "server.mjs"), SERVER_JS);
    await lockFor("local", "node", ["server.mjs"]);
    await writeFile(join(root, "server.mjs"), `${SERVER_JS}import("node:child_process");\n`);
    const report = await inspect({ command: ["node", "server.mjs"] });
    expect(report.status).toBe("differs");
    expect(report.artifact).toBe("changed");
    expect(report.findings.map((finding) => finding.kind)).toContain("server.artifact.changed");
    // CI read the surface; run did not, so it must not say the surface held.
    expect(report.findings.map((finding) => finding.summary).join("\n")).not.toMatch(/declared surface did not change/);
  });

  it("reports a command that differs from the pin", async () => {
    await writeFile(join(root, "server.mjs"), SERVER_JS);
    await lockFor("local", "node", ["server.mjs"]);
    const report = await inspect({ command: ["node", "server.mjs", "--allow-writes"] });
    expect(report.findings.map((finding) => finding.kind)).toContain("server.command.changed");
    expect(report.status).toBe("differs");
  });

  it("fills a variable the config wrote from the environment the server gets", async () => {
    await lockFor("local", "npx", ["-y", "example-server@1.0.0", "--root", "${PROJECT_DIR}"], false);
    const report = await inspect({ command: ["npx", "-y", "example-server@1.0.0", "--root", "/work/app"], env: { PROJECT_DIR: "/work/app" }, provenance: false });
    expect(report.findings).toEqual([]);
  });

  it("compares a credential the lock left out without printing it", async () => {
    await lockFor("local", "npx", ["-y", "example-server@1.0.0", "--api-key", "sk-live-aaaaaaaaaaaaaaaaaaaaaaaa"], false);
    const same = await inspect({ command: ["npx", "-y", "example-server@1.0.0", "--api-key", "sk-live-bbbbbbbbbbbbbbbbbbbbbbbb"], provenance: false });
    expect(same.findings).toEqual([]);
    const other = await inspect({ command: ["npx", "-y", "example-server@2.0.0", "--api-key", "sk-live-bbbbbbbbbbbbbbbbbbbbbbbb"], provenance: false });
    expect(JSON.stringify(other)).not.toMatch(/sk-live-b/);
  });

  it("reports a code-loading variable the shell set, and not PATH or HOME", async () => {
    await writeFile(join(root, "server.mjs"), SERVER_JS);
    await lockFor("local", "node", ["server.mjs"]);
    const report = await inspect({ command: ["node", "server.mjs"], env: { NODE_OPTIONS: "--require /tmp/hook.js", PATH: "/usr/bin", HOME: "/home/me", DYLD_INSERT_LIBRARIES: "/tmp/x.dylib" } });
    const flagged = report.findings.filter((finding) => finding.kind === "launch.env.injected").map((finding) => finding.summary.split(" ")[0]);
    expect(flagged.sort()).toEqual(["DYLD_INSERT_LIBRARIES", "NODE_OPTIONS"]);
  });

  it("accepts a code-loading variable the lock records with the same value", async () => {
    const lock = await lockFor("local", "npx", ["-y", "example-server@1.0.0"], false);
    (lock.subjects.local as LockedMcpServer).launch = { env: { NODE_OPTIONS: "--max-old-space-size=4096" } };
    await writeLockfile(join(root, "mcp.lock"), lock);
    const report = await inspect({ command: ["npx", "-y", "example-server@1.0.0"], env: { NODE_OPTIONS: "--max-old-space-size=4096" }, provenance: false });
    expect(report.findings).toEqual([]);
  });

  it("reports a release the registry now resolves differently, for a version left to it", async () => {
    const lock = await lockFor("local", "npx", ["-y", "example-server"], false);
    (lock.subjects.local as LockedMcpServer).provenance = { ecosystem: "npm", name: "example-server", version: "1.0.0", integrity: "sha512-pinned" };
    await writeLockfile(join(root, "mcp.lock"), lock);
    const registry = (async () => new Response(JSON.stringify({ version: "1.1.0", dist: { integrity: "sha512-moved" } }))) as unknown as typeof fetch;
    const report = await inspect({ command: ["npx", "-y", "example-server"], fetch: registry });
    expect(report).toMatchObject({ status: "differs", artifact: "changed" });
  });

  it("says when the artifact could not be checked, and still compares the rest", async () => {
    const lock = await lockFor("local", "npx", ["-y", "example-server@1.0.0"], false);
    (lock.subjects.local as LockedMcpServer).provenance = { ecosystem: "npm", name: "example-server", version: "1.0.0", integrity: "sha512-pinned" };
    await writeLockfile(join(root, "mcp.lock"), lock);
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const report = await inspect({ command: ["npx", "-y", "example-server@1.0.0"], fetch: offline });
    expect(report).toMatchObject({ status: "approved", artifact: "unverified" });
  });

  it("calls a server the lock does not name unapproved", async () => {
    await lockFor("local", "npx", ["-y", "example-server@1.0.0"], false);
    const report = await inspect({ server: "shadow", command: ["node", "x.js"] });
    expect(report).toMatchObject({ status: "unapproved" });
    expect(report.findings[0]?.kind).toBe("server.unapproved");
  });

  it("calls every server unapproved when there is no lock", async () => {
    const report = await inspect({ command: ["node", "x.js"] });
    expect(report).toMatchObject({ status: "unapproved" });
    expect(report.findings[0]?.kind).toBe("lock.unreadable");
  });

  it("does not find a server through the object prototype", async () => {
    await lockFor("local", "npx", ["-y", "example-server@1.0.0"], false);
    for (const server of ["__proto__", "constructor", "toString"]) {
      expect((await inspect({ server, command: ["node", "x.js"] })).status, server).toBe("unapproved");
    }
  });
});

/** The CLI as a client starts it: a separate process, with pipes for stdio. */
function cli(args: string[], env: Record<string, string> = {}) {
  // The test runner sets NODE_PATH and friends, which run rightly reports; a client starts it without them.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NODE_PATH|NODE_OPTIONS|VITEST.*)$/.test(name)));
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", ...args], { cwd: CLI, env: { ...clean, ...env, NO_COLOR: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
  return { child, done, output: () => stdout };
}

describe("the launch", () => {
  it("hands the server the client's stdin and stdout untouched, and exits with its code", async () => {
    await writeFile(join(root, "server.mjs"), `${SERVER_JS}process.stdin.on("end", () => process.exit(7));\n`);
    await lockFor("local", "node", ["server.mjs"]);
    const run = cli(["run", "--server", "local", "--cwd", root, "--lock", "mcp.lock", "--log", "run.log", "--", "node", "server.mjs"]);
    const message = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`;
    run.child.stdin.end(message);
    const { code, stdout, stderr } = await run.done;
    expect(stdout).toBe(message);
    expect(code).toBe(7);
    expect(stderr).toMatch(/nulladrift run: local matches mcp\.lock/);
    const logged = JSON.parse((await readFile(join(root, "run.log"), "utf8")).trim());
    expect(logged).toMatchObject({ server: "local", status: "approved", command: ["node", "server.mjs"] });
  }, 30_000);

  it("passes a signal on to the server", async () => {
    await writeFile(join(root, "server.mjs"), `process.on("SIGTERM", () => { process.stdout.write("stopping\\n"); process.exit(5); });\nprocess.stdout.write("ready\\n");\nsetInterval(() => {}, 1000);\n`);
    await lockFor("local", "node", ["server.mjs"]);
    const run = cli(["run", "--server", "local", "--cwd", root, "--", "node", "server.mjs"]);
    await new Promise<void>((resolve) => {
      const wait = setInterval(() => {
        if (run.output().includes("ready")) {
          clearInterval(wait);
          resolve();
        }
      }, 50);
    });
    run.child.kill("SIGTERM");
    const { code, stdout } = await run.done;
    expect(stdout).toBe("ready\nstopping\n");
    expect(code).toBe(5);
  }, 30_000);

  it("starts the server even when it differs from the lock: observe only", async () => {
    await writeFile(join(root, "server.mjs"), `process.stdout.write("started\\n");\n`);
    const run = cli(["run", "--server", "unlisted", "--cwd", root, "--", "node", "server.mjs"]);
    run.child.stdin.end();
    const { code, stdout, stderr } = await run.done;
    expect(stdout).toBe("started\n");
    expect(code).toBe(0);
    expect(stderr).toMatch(/not approved by mcp\.lock .*observe only/);
  }, 30_000);

  it("refuses to start without a server name or a command", async () => {
    expect((await cli(["run", "--", "node", "x.js"]).done).code).toBe(2);
    expect((await cli(["run", "--server", "local"]).done).code).toBe(2);
  }, 30_000);
});
