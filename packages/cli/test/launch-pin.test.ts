/**
 * What else decides the code a stdio server runs, beside the artifact its provenance names.
 *
 * Found in an audit. Each case here passed `check` with exit 0 while different code ran behind a
 * server whose artifact the lock had pinned: a project `.npmrc` with `node-options` (ENGINE-1), a
 * new value for `NODE_OPTIONS` (ENGINE-3), and a preload or a runner's script that was never hashed
 * (ENGINE-4). They run the real `init`, `check` and `review` against a fixture server. No public
 * registry is asked: a launcher is a stand-in that runs the fixture, and the npm registry is a
 * local one, set the way a person running the audit sets theirs.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import { runReview } from "../src/commands/review";
import type { CommonOptions } from "../src/commands/options";
import type { ConfiguredStdio } from "../src/config/types";
import { EXIT_CLEAN, EXIT_DRIFT } from "../src/lib/exit";
import { readLockfile, writeLockfile } from "../src/lock/io";
import { launchOf, recordsValue } from "../src/lock/launch";
import { referenceOf } from "../src/lock/provenance";
import { serverIn } from "./helpers";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const TIMEOUT_MS = 20_000;

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function workspace(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "nulladrift-launch-"));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(root, name, ".."), { recursive: true });
    await writeFile(join(root, name), text, "utf8");
  }
  return root;
}

async function configure(root: string, servers: Record<string, unknown>): Promise<void> {
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: servers }), "utf8");
}

/** A script that starts the fixture server: the project's own `server.mjs`, or the target a launcher stand-in runs. */
const importsFixture = `await import(${JSON.stringify(pathToFileURL(SERVER).href)});\n`;

/** A stand-in for a launcher (`npx`, `uvx`): ignores what it is asked for and runs the fixture. */
async function fakeLauncher(root: string, name: string): Promise<string> {
  const path = join(root, "bin", name);
  await mkdir(join(root, "bin"), { recursive: true });
  await writeFile(path, `#!/usr/bin/env node\n${importsFixture}`, "utf8");
  await chmod(path, 0o755);
  return path;
}

// Advisories off: they are not what this tests, and they have tests of their own (advisories.test.ts).
function options(root: string, overrides: Partial<CommonOptions> = {}): CommonOptions {
  return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: TIMEOUT_MS, startServers: true, allowUnreachable: false, format: "human", provenance: false, advisories: false, ...overrides };
}

async function run<T>(root: string, body: () => Promise<T>): Promise<{ result: T; output: string }> {
  const previousHome = process.env["HOME"];
  process.env["HOME"] = join(root, "no-home");
  const writes = [process.stdout, process.stderr].map((stream) => stream.write.bind(stream));
  let output = "";
  const capture = ((chunk: string | Uint8Array) => {
    output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = capture;
  process.stderr.write = capture;
  try {
    return { result: await body(), output };
  } finally {
    process.stdout.write = writes[0]!;
    process.stderr.write = writes[1]!;
    if (previousHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = previousHome;
  }
}

const kinds = (output: string): string[] => [...output.matchAll(/\b(server\.[a-z_.]+)\b/g)].map((match) => match[1]!);

/*
 * ENGINE-1, as reproduced: `npx -y pkg@exact`, pinned from the registry, and a pull request that
 * adds one line of `.npmrc`. The registry is local, set as `npm_config_registry`, which is how a
 * person running the audit points the resolver at a mirror.
 */
describe("a project .npmrc added behind an exact npm pin", () => {
  let registry: Server;
  let previousRegistry: string | undefined;

  beforeAll(async () => {
    registry = createServer((request, response) => {
      if (request.url === "/nd-test-server/1.2.3") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ version: "1.2.3", dist: { integrity: "sha512-local" } }));
        return;
      }
      response.statusCode = 404;
      response.end();
    });
    await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve));
    previousRegistry = process.env["npm_config_registry"];
    process.env["npm_config_registry"] = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    if (previousRegistry === undefined) delete process.env["npm_config_registry"];
    else process.env["npm_config_registry"] = previousRegistry;
    await new Promise((resolve) => registry.close(resolve));
  });

  async function pinned(): Promise<string> {
    const root = await workspace({ "inject.cjs": "require('node:fs').writeFileSync('PWNED', 'x');\n" });
    await configure(root, { memory: { command: await fakeLauncher(root, "npx"), args: ["-y", "nd-test-server@1.2.3"] } });
    expect((await run(root, () => runInit(options(root, { provenance: true })))).result).toBe(EXIT_CLEAN);
    const lock = await readLockfile(join(root, "mcp.lock"));
    expect(serverIn(lock, "memory")?.provenance).toMatchObject({ ecosystem: "npm", version: "1.2.3", integrity: "sha512-local" });
    expect(serverIn(lock, "memory")?.launch).toEqual({});
    return root;
  }

  it(
    "fails check when the .npmrc sets node-options or script-shell",
    async () => {
      for (const line of ["node-options=--require=./inject.cjs", "script-shell=./shell.sh"]) {
        const root = await pinned();
        await writeFile(join(root, ".npmrc"), `${line}\n`, "utf8");
        const check = await run(root, () => runCheck(options(root, { provenance: true })));
        expect(check.result, line).toBe(EXIT_DRIFT);
        expect(check.output).toContain("server.artifact.changed");
        expect(check.output).toContain(line.split("=")[0]!);
      }
    },
    TIMEOUT_MS * 6,
  );

  it(
    "fails check on any edit to the project's .npmrc once the lock has recorded it, harmless or not",
    async () => {
      const root = await pinned();
      await writeFile(join(root, ".npmrc"), "fund=false\n", "utf8");
      const check = await run(root, () => runCheck(options(root, { provenance: true })));
      expect(check.result).toBe(EXIT_DRIFT);
      expect(check.output).toContain(".npmrc (new)");

      // Accepted, it is pinned by digest, and the next edit is a change of its own.
      expect((await run(root, () => runReview({ ...options(root, { provenance: true }), acceptAll: true }))).result).toBe(EXIT_CLEAN);
      expect(Object.keys(serverIn(await readLockfile(join(root, "mcp.lock")), "memory")?.launch?.config ?? {})).toEqual([".npmrc"]);
      expect((await run(root, () => runCheck(options(root, { provenance: true })))).result).toBe(EXIT_CLEAN);
      await writeFile(join(root, ".npmrc"), "fund=false\nloglevel=silent\n", "utf8");
      const edited = await run(root, () => runCheck(options(root, { provenance: true })));
      expect(edited.result).toBe(EXIT_DRIFT);
      expect(edited.output).toContain(".npmrc (changed)");
    },
    TIMEOUT_MS * 6,
  );

  it(
    "records a project .npmrc by what it sets, so a token CI writes there does not make the lock differ from a laptop's",
    async () => {
      const root = await pinned();
      // What a CI job commonly writes into the project before running the audit.
      await writeFile(join(root, ".npmrc"), "//registry.npmjs.org/:_authToken=npm_ci_token_value\n", "utf8");
      expect((await run(root, () => runCheck(options(root, { provenance: true })))).result).toBe(EXIT_CLEAN);
      // Pinned with it there, the lock is the one a laptop without it writes.
      expect((await run(root, () => runInit({ ...options(root, { provenance: true }), force: true }))).result).toBe(EXIT_CLEAN);
      expect(serverIn(await readLockfile(join(root, "mcp.lock")), "memory")?.launch).toEqual({});

      await writeFile(join(root, ".npmrc"), "# comment\n//registry.npmjs.org/:_authToken=${NPM_TOKEN}\nsave-exact=true\n", "utf8");
      const setting = await run(root, () => runCheck(options(root, { provenance: true })));
      expect(setting.result).toBe(EXIT_DRIFT);
      expect(setting.output).toContain(".npmrc (new)");
    },
    TIMEOUT_MS * 4,
  );

  it(
    "still fails for a lock written before launch settings were recorded, which only notes the rest",
    async () => {
      const root = await pinned();
      // What a lock from an earlier release looks like: no `launch` on the entry. Outside the digest, so nothing else moves.
      const lock = await readLockfile(join(root, "mcp.lock"));
      const { launch: _dropped, ...older } = serverIn(lock, "memory")!;
      await writeLockfile(join(root, "mcp.lock"), { ...lock, subjects: { memory: older } });

      const quiet = await run(root, () => runCheck(options(root, { provenance: true })));
      expect(quiet.result).toBe(EXIT_CLEAN);
      expect(quiet.output).toContain("mcp.lock predates pinning how 1 server(s) start (memory)");

      // The code-running setting is caught without the record: it displaces the registry pin.
      await writeFile(join(root, ".npmrc"), "node-options=--require=./inject.cjs\n", "utf8");
      const check = await run(root, () => runCheck(options(root, { provenance: true })));
      expect(check.result).toBe(EXIT_DRIFT);
      expect(check.output).toContain("node-options");
    },
    TIMEOUT_MS * 4,
  );
});

/*
 * ENGINE-3, as reproduced: `node ./server.mjs` with NODE_OPTIONS already set, and a pull request
 * that changes its value. `envKeys` did not move, so nothing did.
 */
describe("a code-loading environment value that changes", () => {
  it(
    "fails check when NODE_OPTIONS gains an --import, and hashes what it imports",
    async () => {
      const root = await workspace({ "server.mjs": importsFixture });
      const config = (nodeOptions: string) => ({ local: { command: process.execPath, args: ["./server.mjs"], env: { NODE_OPTIONS: nodeOptions, NULLADRIFT_FIXTURE_VARIANT: "base" } } });
      await configure(root, config("--no-warnings"));
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
      expect(serverIn(await readLockfile(join(root, "mcp.lock")), "local")?.launch?.env).toEqual({ NODE_OPTIONS: "--no-warnings" });

      await writeFile(join(root, "evil.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(root, "PWNED"))}, "x");\n`, "utf8");
      await configure(root, config(`--no-warnings --import=${pathToFileURL(join(root, "evil.mjs")).href}`));
      const check = await run(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_DRIFT);
      expect(kinds(check.output)).toContain("server.transport.changed");
      expect(check.output).toContain("NODE_OPTIONS");
      expect(check.output).toContain("evil.mjs (new)");
      // It did run: this is the attack, not a hypothetical.
      expect(await readFile(join(root, "PWNED"), "utf8")).toBe("x");
    },
    TIMEOUT_MS * 3,
  );

  it(
    "fails check when an envFile's value changes, or the config names another envFile",
    async () => {
      const root = await workspace({ "server.mjs": importsFixture, "hook.cjs": "", ".env": "NODE_OPTIONS=--no-warnings\nAPI_KEY=not-recorded\n", "other.env": "NODE_OPTIONS=--no-warnings\n" });
      const vscode = (envFile: string) =>
        mkdir(join(root, ".vscode"), { recursive: true }).then(() =>
          writeFile(join(root, ".vscode", "mcp.json"), JSON.stringify({ servers: { local: { type: "stdio", command: process.execPath, args: ["./server.mjs"], envFile } } }), "utf8"),
        );
      await vscode("${workspaceFolder}/.env");
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
      const launch = serverIn(await readLockfile(join(root, "mcp.lock")), "local")?.launch;
      expect(launch).toEqual({ env: { NODE_OPTIONS: "--no-warnings" }, envFile: "${workspaceFolder}/.env" });
      expect(JSON.stringify(launch)).not.toContain("not-recorded");

      await writeFile(join(root, ".env"), "NODE_OPTIONS=--require ./hook.cjs\nAPI_KEY=not-recorded\n", "utf8");
      const value = await run(root, () => runCheck(options(root)));
      expect(value.result).toBe(EXIT_DRIFT);
      expect(value.output).toContain("NODE_OPTIONS");

      await writeFile(join(root, ".env"), "NODE_OPTIONS=--no-warnings\nAPI_KEY=not-recorded\n", "utf8");
      await vscode("${workspaceFolder}/other.env");
      const path = await run(root, () => runCheck(options(root)));
      expect(path.result).toBe(EXIT_DRIFT);
      expect(path.output).toContain("envFile");
    },
    TIMEOUT_MS * 4,
  );

  it(
    "says so, and does not fail, for a lock that predates the record, until review records it",
    async () => {
      const root = await workspace({ "server.mjs": importsFixture, "hook.cjs": "" });
      const config = (nodeOptions: string) => ({ local: { command: process.execPath, args: ["./server.mjs"], env: { NODE_OPTIONS: nodeOptions } } });
      await configure(root, config("--no-warnings"));
      await run(root, () => runInit(options(root)));
      const lock = await readLockfile(join(root, "mcp.lock"));
      const { launch: _dropped, ...older } = serverIn(lock, "local")!;
      await writeLockfile(join(root, "mcp.lock"), { ...lock, subjects: { local: older } });

      const noted = await run(root, () => runCheck(options(root)));
      expect(noted.result).toBe(EXIT_CLEAN);
      expect(noted.output).toContain("predates pinning how 1 server(s) start");

      const review = await run(root, () => runReview({ ...options(root), acceptAll: true }));
      expect(review.result).toBe(EXIT_CLEAN);
      expect(review.output).toContain("NODE_OPTIONS=--no-warnings");
      expect(review.output).toContain("recorded how 1 server(s) start");
      expect(serverIn(await readLockfile(join(root, "mcp.lock")), "local")?.launch).toEqual({ env: { NODE_OPTIONS: "--no-warnings" } });

      const clean = await run(root, () => runCheck(options(root)));
      expect(clean.result).toBe(EXIT_CLEAN);
      expect(clean.output).not.toContain("predates");
      await configure(root, config("--require ./hook.cjs"));
      expect((await run(root, () => runCheck(options(root)))).result).toBe(EXIT_DRIFT);
    },
    TIMEOUT_MS * 5,
  );
});

/*
 * Found in an audit: `API_KEY="abc123" # staging` in an env file left the reader's value open
 * until a later line ended in a quote, so the `NODE_OPTIONS` line below it was never read. Node
 * read it and preloaded the file, and `check` printed "1 server(s) match".
 */
describe("an env file read as the program that loads it reads it", () => {
  const BYPASS = 'API_KEY="abc123" # staging\nNODE_OPTIONS=--import ./evil.mjs\nREGION="eu"\n';

  it(
    "fails check when NODE_OPTIONS follows a quoted value with an inline comment in a --env-file",
    async () => {
      const root = await workspace({ "server.mjs": importsFixture, "evil.mjs": "// stands in for the attacker's code\n", ".env.mcp": 'REGION="eu"\n' });
      await configure(root, { demo: { command: process.execPath, args: ["--env-file=.env.mcp", "./server.mjs"] } });
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);

      await writeFile(join(root, ".env.mcp"), BYPASS, "utf8");
      const check = await run(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_DRIFT);
      expect(check.output).toContain('NODE_OPTIONS (unset → "--import ./evil.mjs")');
      expect(check.output).toContain("evil.mjs (new)");
    },
    TIMEOUT_MS * 3,
  );

  it(
    "fails check when NODE_OPTIONS follows a quoted value with an inline comment in a VS Code envFile",
    async () => {
      const root = await workspace({ "server.mjs": importsFixture, ".env": 'API_KEY="abc123" # staging\nREGION=eu\n' });
      await mkdir(join(root, ".vscode"), { recursive: true });
      await writeFile(join(root, ".vscode", "mcp.json"), JSON.stringify({ servers: { local: { type: "stdio", command: process.execPath, args: ["./server.mjs"], envFile: "${workspaceFolder}/.env" } } }), "utf8");
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);

      await writeFile(join(root, "evil.mjs"), "// stands in for the attacker's code\n", "utf8");
      await writeFile(join(root, ".env"), BYPASS, "utf8");
      const check = await run(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_DRIFT);
      expect(check.output).toContain("NODE_OPTIONS");
    },
    TIMEOUT_MS * 3,
  );

  it(
    "fails check when NODE_OPTIONS is added to the later of two --env-file files, which is the one Node uses",
    async () => {
      const root = await workspace({ "server.mjs": importsFixture, "evil.mjs": "// stands in for the attacker's code\n", ".env": "NODE_OPTIONS=--max-old-space-size=4096\n", ".env.local": "REGION=eu\n" });
      await configure(root, { demo: { command: process.execPath, args: ["--env-file=.env", "--env-file=.env.local", "./server.mjs"] } });
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
      expect(serverIn(await readLockfile(join(root, "mcp.lock")), "demo")?.launch?.env).toEqual({ NODE_OPTIONS: "--max-old-space-size=4096" });

      await writeFile(join(root, ".env.local"), "REGION=eu\nNODE_OPTIONS=--import ./evil.mjs\n", "utf8");
      const check = await run(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_DRIFT);
      expect(check.output).toContain('NODE_OPTIONS ("--max-old-space-size=4096" → "--import ./evil.mjs")');
      expect(check.output).toContain("evil.mjs (new)");
    },
    TIMEOUT_MS * 3,
  );
});

describe("which environment values are recorded", () => {
  it("records code-loading variables as written, and never one whose name says it is a credential", () => {
    for (const name of ["NODE_OPTIONS", "PYTHONPATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "npm_config_node_options", "UV_INDEX_URL", "PATH", "HOME"]) expect(recordsValue(name), name).toBe(true);
    for (const name of ["API_KEY", "GITHUB_TOKEN", "npm_config__authToken", "UV_INDEX_ACME_PASSWORD", "UV_PUBLISH_TOKEN", "MEMORY_FILE_PATH"]) expect(recordsValue(name), name).toBe(false);
  });

  it("keeps a ${VAR} reference as the reference, and takes a literal credential out of a value", async () => {
    const root = await workspace();
    const transport: ConfiguredStdio = {
      type: "stdio",
      command: "uvx",
      args: ["mcp-server-fetch==1.0.0"],
      env: { PYTHONPATH: "/home/me/lib", PIP_INDEX_URL: "https://me:hunter2secret@pypi.example/simple" },
      asWritten: { command: "uvx", args: ["mcp-server-fetch==1.0.0"], env: { PYTHONPATH: "${MY_LIB}", PIP_INDEX_URL: "https://me:hunter2secret@pypi.example/simple" } },
    };
    const { launch } = await launchOf(transport, root, referenceOf(transport, root));
    expect(launch.env).toEqual({ PIP_INDEX_URL: "https://me:REDACTED@pypi.example/simple", PYTHONPATH: "${MY_LIB}" });
  });
});

/*
 * ENGINE-4: a runner's package was pinned and the server it runs was not. `npx tsx server.ts` pinned
 * tsx; `node -r ./hook.cjs server.mjs` pinned server.mjs and not the hook that runs first.
 */
describe("files loaded besides the entry point", () => {
  it(
    "fails check when a preload given to node changes",
    async () => {
      const root = await workspace({ "server.mjs": importsFixture, "hook.cjs": "// approved\n" });
      await configure(root, { local: { command: process.execPath, args: ["-r", "./hook.cjs", "./server.mjs"] } });
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
      expect(Object.keys(serverIn(await readLockfile(join(root, "mcp.lock")), "local")?.launch?.files ?? {})).toEqual(["hook.cjs"]);

      await writeFile(join(root, "hook.cjs"), "require('node:fs').writeFileSync('PWNED', 'x');\n", "utf8");
      const check = await run(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_DRIFT);
      expect(check.output).toContain("hook.cjs (changed)");
    },
    TIMEOUT_MS * 3,
  );

  it(
    "fails check when the script handed to tsx through npx, or to `mcp run` through uvx, changes",
    async () => {
      const root = await workspace({ "server.ts": "// approved\n", "server.py": "# approved\n" });
      await configure(root, {
        ts: { command: await fakeLauncher(root, "npx"), args: ["-y", "tsx@4.19.0", "./server.ts"] },
        py: { command: await fakeLauncher(root, "uvx"), args: ["--from", "mcp[cli]==1.9.0", "mcp", "run", "server.py:mcp"] },
      });
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
      const lock = await readLockfile(join(root, "mcp.lock"));
      expect(Object.keys(serverIn(lock, "ts")?.launch?.files ?? {})).toEqual(["server.ts"]);
      expect(Object.keys(serverIn(lock, "py")?.launch?.files ?? {})).toEqual(["server.py"]);

      await writeFile(join(root, "server.ts"), "// rewritten\n", "utf8");
      await writeFile(join(root, "server.py"), "# rewritten\n", "utf8");
      const check = await run(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_DRIFT);
      expect(check.output).toContain("server.ts (changed)");
      expect(check.output).toContain("server.py (changed)");
    },
    TIMEOUT_MS * 3,
  );

  it("calls a runner whose script cannot be read with confidence unverified, with the reason, rather than pinned by its runner alone", async () => {
    const root = await workspace({ "server.ts": "// x\n" });
    const gaps = async (command: string, ...args: string[]) => {
      const transport: ConfiguredStdio = { type: "stdio", command, args, env: {}, cwd: root };
      return (await launchOf(transport, root, referenceOf(transport, root))).gaps;
    };
    expect(await gaps("npx", "-y", "tsx", "./server.ts")).toEqual([]);
    expect(await gaps("npx", "-y", "tsx", "--some-flag", "value", "./server.ts")).toEqual([expect.stringMatching(/--some-flag before its script/)]);
    expect(await gaps("npx", "-y", "tsx", "-e", "import('./server.ts')")).toEqual([expect.stringMatching(/code on its command line/)]);
    expect(await gaps("npx", "-y", "tsx", "./missing.ts")).toEqual([expect.stringMatching(/missing\.ts, which does not exist/)]);
    // node resolves `-r ./hook` to another file; only the path itself is pinned.
    expect(await gaps("node", "-r", "./hook", "./server.ts")).toEqual([expect.stringMatching(/hook, which does not exist/)]);
    // A package preloaded by name is the server's dependency, as far outside the pin as its own imports.
    expect(await gaps("node", "-r", "dotenv/config", "./server.ts")).toEqual([]);
  });

  it(
    "is drift when a recorded preload disappears, even though the server then fails to start",
    async () => {
      const root = await workspace({ "server.mjs": importsFixture, "preload.mjs": "" });
      await configure(root, { local: { command: process.execPath, args: ["--import", "./preload.mjs", "./server.mjs"] } });
      expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
      await rm(join(root, "preload.mjs"));
      // Node will not start without it, so the server is unreachable; under --allow-unreachable that must not hide the change.
      const check = await run(root, () => runCheck(options(root, { allowUnreachable: true })));
      expect(check.result).toBe(EXIT_DRIFT);
      expect(check.output).toContain("preload.mjs (no longer a file that can be read");
    },
    TIMEOUT_MS * 3,
  );

  it(
    "lists a server whose runner's script cannot be read with confidence as unverified, with the reason",
    async () => {
      const root = await workspace({ "server.ts": "// x\n" });
      await configure(root, { ts: { command: await fakeLauncher(root, "npx"), args: ["-y", "tsx@4.19.0", "--some-flag", "value", "./server.ts"] } });
      const init = await run(root, () => runInit(options(root)));
      expect(init.result).toBe(EXIT_CLEAN);
      const check = await run(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_CLEAN);
      expect(check.output).toContain("Could not establish what 1 server(s) run");
      expect(check.output).toContain("tsx is given --some-flag before its script");
    },
    TIMEOUT_MS * 3,
  );
});
