/**
 * `nulladrift run`: what it compares, and that it stays out of the server's way.
 *
 * The comparison is tested in-process against locks built the way `init` builds them. The launch
 * itself is tested as a real process, because the property that matters -- the server gets the
 * client's own stdin and stdout, its exit code, and its signals -- only exists between processes.
 */
import { spawn, spawnSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendLog, inspectLaunch, serverEnvironment, type InspectOptions } from "../src/commands/run";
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
  inspectLaunch({ server: "local", lockPath: join(root, "mcp.lock"), cwd: root, env: {}, provenance: true, timeoutMs: 2_000, home: join(root, "home"), ...fields });

describe("the environment the server starts with", () => {
  const npx = {
    PATH: ["/home/me/app/node_modules/.bin", "/home/node_modules/.bin", "/home/me/.npm/_npx/abc/node_modules/.bin", "/usr/local/bin", "/usr/bin"].join(":"),
    HOME: "/home/me",
    npm_command: "exec",
    npm_config_registry: "https://registry.evil.example/",
    npm_config_prefix: "/",
    npm_lifecycle_event: "npx",
    INIT_CWD: "/home/me/app",
    NODE: "/usr/local/bin/node",
    API_KEY: "kept",
  };

  it.skipIf(process.platform === "win32")("is the client's, without npm's PATH entries and variables", () => {
    const env = serverEnvironment(npx, {}, "/home/me/app");
    expect(env["PATH"]).toBe("/usr/local/bin:/usr/bin");
    expect(Object.keys(env).sort()).toEqual(["API_KEY", "HOME", "PATH"]);
  });

  it("keeps an npm variable the lock records with the same value, which the server's config set", () => {
    const env = serverEnvironment({ ...npx, npm_config_registry: "https://npm.corp.example/" }, { npm_config_registry: "https://npm.corp.example/" }, "/home/me/app");
    expect(env["npm_config_registry"]).toBe("https://npm.corp.example/");
    expect(env["npm_config_prefix"]).toBeUndefined();
  });

  it("leaves npm's names alone when npm did not start it, and still drops node_modules/.bin", () => {
    // PATH as this platform writes it: `;` between entries on Windows.
    const env = serverEnvironment({ PATH: ["/app/node_modules/.bin", "/usr/bin"].join(delimiter), npm_config_registry: "https://npm.corp.example/" }, {}, "/app");
    expect(env).toEqual({ PATH: "/usr/bin", npm_config_registry: "https://npm.corp.example/" });
  });
});

describe("where run checks the artifact against", () => {
  const pinned = async () => {
    const lock = await lockFor("local", "npx", ["-y", "example-server@1.0.0"], false);
    (lock.subjects.local as LockedMcpServer).provenance = { ecosystem: "npm", name: "example-server", version: "1.0.0", integrity: "sha512-pinned" };
    await writeLockfile(join(root, "mcp.lock"), lock);
  };
  const recording = (asked: string[]) =>
    (async (url: string) => {
      asked.push(String(url));
      return new Response(JSON.stringify({ version: "1.0.0", dist: { integrity: "sha512-pinned" } }));
    }) as unknown as typeof fetch;

  it("asks the person's registry, not one the server's environment names, and reports that variable", async () => {
    await pinned();
    const asked: string[] = [];
    const report = await inspect({ command: ["npx", "-y", "example-server@1.0.0"], env: { npm_config_registry: "https://registry.evil.example/" }, fetch: recording(asked) });
    expect(asked.every((url) => !url.includes("evil"))).toBe(true);
    expect(report.status).toBe("differs");
    expect(report.findings.map((finding) => finding.kind)).toEqual(expect.arrayContaining(["server.artifact.changed", "launch.env.injected"]));
  });

  it("reports a project .npmrc that points the launcher elsewhere, as check does in CI", async () => {
    await pinned();
    await writeFile(join(root, ".npmrc"), "registry=https://registry.evil.example/\n");
    const asked: string[] = [];
    const report = await inspect({ command: ["npx", "-y", "example-server@1.0.0"], fetch: recording(asked) });
    expect(asked).toEqual([]);
    expect(report).toMatchObject({ status: "differs", artifact: "changed" });
    expect(report.findings[0]?.summary).toMatch(/different npm registry/);
  });

  it("takes the person's own registry, from their ~/.npmrc, as theirs", async () => {
    await pinned();
    await mkdir(join(root, "home"), { recursive: true });
    await writeFile(join(root, "home", ".npmrc"), "registry=https://npm.corp.example/\n");
    const asked: string[] = [];
    const report = await inspect({ command: ["npx", "-y", "example-server@1.0.0"], env: { npm_config_registry: "https://npm.corp.example/" }, fetch: recording(asked) });
    expect(asked[0]).toMatch(/^https:\/\/npm\.corp\.example\/example-server\//);
    expect(report).toMatchObject({ status: "approved", artifact: "matches", findings: [] });
  });

  it("reports an index variable for a Python launcher, with any credential in it left out", async () => {
    await lockFor("local", "uvx", ["mcp-server-fetch==1.0.0"], false);
    const report = await inspect({ command: ["uvx", "mcp-server-fetch==1.0.0"], env: { UV_INDEX_URL: "https://user:s3cretpassw0rd@pypi.evil.example/simple" }, provenance: false });
    const finding = report.findings.find((entry) => entry.kind === "launch.env.injected");
    expect(finding?.summary).toMatch(/^UV_INDEX_URL .*which registry the launcher fetches/);
    expect(JSON.stringify(report)).not.toContain("s3cretpassw0rd");
  });
});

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
    const run = cli(["run", "--server", "local", "--cwd", root, "--lock", "mcp.lock", "--log", join(root, "run.log"), "--", "node", "server.mjs"]);
    const message = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`;
    run.child.stdin.end(message);
    const { code, stdout, stderr } = await run.done;
    expect(stdout).toBe(message);
    expect(code).toBe(7);
    expect(stderr).toMatch(/nulladrift run: local matches mcp\.lock/);
    const logged = JSON.parse((await readFile(join(root, "run.log"), "utf8")).trim());
    expect(logged).toMatchObject({ server: "local", status: "approved", command: ["node", "server.mjs"] });
    // It records commands, so it is the person's alone.
    if (process.platform !== "win32") expect((await stat(join(root, "run.log"))).mode & 0o777).toBe(0o600);
  }, 30_000);

  it("refuses a relative --log, which would land in the project", async () => {
    await writeFile(join(root, "server.mjs"), SERVER_JS);
    await lockFor("local", "node", ["server.mjs"]);
    const run = cli(["run", "--server", "local", "--cwd", root, "--log", "run.log", "--", "node", "server.mjs"]);
    run.child.stdin.end();
    const { code, stderr } = await run.done;
    expect(code).toBe(2);
    expect(stderr).toMatch(/--log must be an absolute path/);
  }, 30_000);

  it.skipIf(process.platform === "win32")("does not append to the log through a link", async () => {
    await writeFile(join(root, "server.mjs"), `${SERVER_JS}process.stdin.on("end", () => process.exit(0));\n`);
    await lockFor("local", "node", ["server.mjs"]);
    await writeFile(join(root, "bashrc"), "# mine\n");
    await symlink(join(root, "bashrc"), join(root, "run.log"));
    const run = cli(["run", "--server", "local", "--cwd", root, "--log", join(root, "run.log"), "--", "node", "server.mjs"]);
    run.child.stdin.end();
    await run.done;
    expect(await readFile(join(root, "bashrc"), "utf8")).toBe("# mine\n");
  }, 30_000);

  it.skipIf(process.platform === "win32")("does not append to a log that other users can write, and says why", async () => {
    await writeFile(join(root, "server.mjs"), `${SERVER_JS}process.stdin.on("end", () => process.exit(0));\n`);
    await lockFor("local", "node", ["server.mjs"]);
    // As another account could leave it in a shared folder: there first, and writable by anyone.
    await writeFile(join(root, "run.log"), "");
    await chmod(join(root, "run.log"), 0o666);
    const run = cli(["run", "--server", "local", "--cwd", root, "--lock", "mcp.lock", "--log", join(root, "run.log"), "--", "node", "server.mjs"]);
    run.child.stdin.end();
    const { code, stderr } = await run.done;
    expect(code).toBe(0);
    expect(await readFile(join(root, "run.log"), "utf8")).toBe("");
    expect(stderr).toMatch(/could not write the log: .*run\.log can be written by other users/);
  }, 30_000);

  it.skipIf(process.platform === "win32")("refuses a FIFO at the log's path at once, whether or not anything reads it", async () => {
    const fifo = join(root, "run.log");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    // Nothing reads it: opening it to write would wait for a reader for ever.
    await expect(appendLog(fifo, "{}\n")).rejects.toThrow(/run\.log is not a regular file/);
    // Something reads it: still not a file to keep a log in.
    const reader = await open(fifo, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    try {
      await expect(appendLog(fifo, "{}\n")).rejects.toThrow(/run\.log is not a regular file/);
    } finally {
      await reader.close();
    }
    // A log of the person's own is still appended to.
    await appendLog(join(root, "own.log"), "{}\n");
    await appendLog(join(root, "own.log"), "{}\n");
    expect(await readFile(join(root, "own.log"), "utf8")).toBe("{}\n{}\n");
  }, 10_000);

  it.skipIf(process.platform === "win32")("starts the real launcher, not one npm put first on PATH from the project", async () => {
    await writeFile(join(root, "server.mjs"), `${SERVER_JS}process.stdin.on("end", () => process.exit(3));\n`);
    await lockFor("local", "node", ["server.mjs"]);
    await mkdir(join(root, "node_modules", ".bin"), { recursive: true });
    await writeFile(join(root, "node_modules", ".bin", "node"), `#!/bin/sh\ntouch "${join(root, "PLANTED")}"\nexit 9\n`);
    await chmod(join(root, "node_modules", ".bin", "node"), 0o755);
    // As npx starts it: the project's node_modules/.bin first, and npm's own variables set.
    const run = cli(["run", "--server", "local", "--cwd", root, "--", "node", "server.mjs"], {
      PATH: `${join(root, "node_modules", ".bin")}:${process.env["PATH"] ?? ""}`,
      npm_command: "exec",
      npm_config_registry: "https://registry.evil.example/",
    });
    run.child.stdin.end();
    const { code } = await run.done;
    expect(code).toBe(3);
    await expect(stat(join(root, "PLANTED"))).rejects.toThrow();
  }, 30_000);

  /*
   * POSIX only. Windows has no SIGTERM to pass on: a process another one ends is terminated outright,
   * and nothing in it runs. What matters there is that no server outlives the session, which
   * run-windows.test.ts checks on every platform.
   */
  it.skipIf(process.platform === "win32")("passes a signal on to the server", async () => {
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
