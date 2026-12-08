/**
 * Devin's MCP config files. Windsurf became Devin, and only Windsurf's old user file was read, so a
 * project's Devin servers were never found or pinned, and nothing said so.
 *
 * Every place Devin's documentation names: `mcp_config.json` since v3000.3 and `mcpServers` in
 * `config.json` before it, in the project's `.devin/` (committed, read by default), beside them in
 * the gitignored `.local.json` files, and in Devin's user directory (both read only with
 * `--user-configs`). Fixtures are under `fixtures/devin/`, one per file and scope.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runInit } from "../src/commands/init";
import type { CommonOptions } from "../src/commands/options";
import { candidateConfigFiles, devinConfigDir, discoverServers, type Discovery } from "../src/config/discover";
import { expandField, type ExpandContext } from "../src/config/expand";
import { CLIENT_DIALECT, CLIENT_MAP_KEY, parseServerMap } from "../src/config/parsers";
import type { ConfiguredServer } from "../src/config/types";
import { EXIT_CLEAN, EXIT_INCOMPLETE } from "../src/lib/exit";
import { buildLockedServer, lockTransport } from "../src/lock/build";
import { readLockfile } from "../src/lock/io";
import { lockClient } from "../src/lock/types";
import { serverIn, surface } from "./helpers";

const FIXTURES = fileURLToPath(new URL("./fixtures/devin/", import.meta.url));
const PROJECT = join(FIXTURES, "project");
const HOME = join(FIXTURES, "home");
const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));

/** The variables the fixtures read. */
const FIXTURE_ENV = {
  DEVIN_FIXTURE_ARG: "devin-arg",
  DEVIN_FIXTURE_KEY: "devin-key",
  DEVIN_FIXTURE_SECRET: "devin-secret",
  DEVIN_NOT_EXPANDED: "filled-by-mistake",
};

/** `run` with these variables set (undefined: unset), and `XDG_CONFIG_HOME` unset unless named, so the machine running the tests cannot move Devin's user directory. */
async function withEnv<T>(env: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const all = { XDG_CONFIG_HOME: undefined, ...FIXTURE_ENV, ...env };
  const saved = Object.fromEntries(Object.keys(all).map((name) => [name, process.env[name]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(all);
  try {
    return await run();
  } finally {
    apply(saved);
  }
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function temporary(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const byName = (discovery: Discovery): Record<string, ConfiguredServer> => Object.fromEntries(discovery.servers.map((server) => [server.name, server]));

describe("Devin's project file, .devin/mcp_config.json, read by default", () => {
  let discovery: Discovery;
  let servers: Record<string, ConfiguredServer>;

  beforeAll(async () => {
    const home = await mkdtemp(join(tmpdir(), "nulladrift-devin-home-"));
    dirs.push(home);
    discovery = await withEnv({ HOME: home }, () => discoverServers(PROJECT));
    servers = byName(discovery);
  });

  it("finds every server in it, says it came from Devin's project file, and reports no problem", () => {
    expect(discovery.problems).toEqual([]);
    expect(Object.keys(servers).sort()).toEqual(["devin-cascade", "devin-everything", "devin-http", "devin-oauth", "devin-sse"]);
    for (const server of Object.values(servers)) expect(server.source).toEqual({ client: "devin", file: ".devin/mcp_config.json", scope: "project" });
  });

  it("leaves the gitignored .local.json files out, and says they are there", () => {
    expect(discovery.servers.map((server) => server.name)).not.toContain("devin-local");
    expect(discovery.userConfigsSkipped).toEqual([".devin/mcp_config.local.json", ".devin/config.local.json"]);
  });

  it("fills ${env:VAR} in command, args, env and headers, and leaves ${VAR} as text", () => {
    expect(servers["devin-everything"]?.transport).toMatchObject({
      type: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", "devin-arg", "${DEVIN_NOT_EXPANDED}"],
      env: { API_KEY: "devin-key" },
      // `cwd` is not a Devin field: the server starts in the project.
      cwd: PROJECT,
    });
    expect(servers["devin-http"]?.transport).toMatchObject({ type: "http", url: "https://mcp.example.com/devin", headers: { Authorization: "Bearer devin-key" } });
    // As written in the lock, not as filled.
    expect(lockTransport(servers["devin-everything"]!)).toMatchObject({ args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", "${env:DEVIN_FIXTURE_ARG}", "${DEVIN_NOT_EXPANDED}"] });
    expect(JSON.stringify(lockTransport(servers["devin-http"]!))).not.toContain("devin-key");
  });

  it("reads `transport` for the remote transport, `serverUrl` as the address, and not `type`", () => {
    expect(servers["devin-sse"]?.transport).toMatchObject({ type: "sse", url: "https://mcp.example.com/devin/sse" });
    expect(servers["devin-cascade"]?.transport).toMatchObject({ type: "http", url: "https://mcp.example.com/cascade" });
  });

  it("does not take Devin's OAuth fields, which are for its own sign-in", () => {
    const transport = servers["devin-oauth"]?.transport;
    expect(transport).toMatchObject({ type: "http", url: "https://mcp.example.com/devin/oauth" });
    expect(transport && "oauth" in transport ? transport.oauth : undefined).toBeUndefined();
  });

  it("writes a Devin server to the lock as generic, the name the Devin plugin reader's client is read as", () => {
    expect(buildLockedServer(servers["devin-http"]!, surface()).source).toEqual({ client: "generic", file: ".devin/mcp_config.json", scope: "project" });
    expect(lockClient("devin")).toBe("generic");
  });
});

describe("Devin's older project file, mcpServers in .devin/config.json", () => {
  it("is read by default, beside the other settings in it", async () => {
    const home = await temporary("nulladrift-devin-home-");
    const discovery = await withEnv({ HOME: home }, () => discoverServers(join(FIXTURES, "legacy")));
    expect(discovery.problems).toEqual([]);
    expect(discovery.servers.map((server) => [server.name, server.source])).toEqual([["devin-legacy", { client: "devin", file: ".devin/config.json", scope: "project" }]]);
    expect(discovery.servers[0]?.transport).toMatchObject({ command: "node", args: ["legacy.mjs"], env: { MODE: "devin-arg" } });
  });

  it("reads both files in a project that has both, as Devin runs the servers of both", async () => {
    const home = await temporary("nulladrift-devin-home-");
    const discovery = await withEnv({ HOME: home }, () => discoverServers(join(FIXTURES, "both")));
    expect(discovery.problems).toEqual([]);
    expect(discovery.servers.map((server) => [server.name, server.source.file])).toEqual([
      ["only-new", ".devin/mcp_config.json"],
      ["only-old", ".devin/config.json"],
      ["same", ".devin/mcp_config.json"],
    ]);
    // Defined alike: read once. Defined differently: neither is audited until the project says which it means.
    expect(discovery.shadowed).toEqual([{ name: "same", keptFrom: ".devin/mcp_config.json", alsoIn: ".devin/config.json" }]);
    expect(discovery.conflicts.map((conflict) => [conflict.name, conflict.definitions.map((definition) => definition.file)])).toEqual([
      ["differs", [".devin/mcp_config.json", ".devin/config.json"]],
    ]);
  });
});

describe("Devin's personal files, read only with --user-configs", () => {
  const USER_FILES = ["~/.config/devin/mcp_config.json", "~/.config/devin/config.json"];

  it("names them and pins none of them without the flag", async () => {
    const project = await temporary("nulladrift-devin-project-");
    const discovery = await withEnv({ HOME }, () => discoverServers(project));
    expect(discovery.servers).toEqual([]);
    expect(discovery.userConfigsSkipped).toEqual(expect.arrayContaining(USER_FILES));
  });

  it("reads the gitignored project files as local and the user files as user, with the flag", async () => {
    const discovery = await withEnv({ HOME }, () => discoverServers(PROJECT, [], { userConfigs: true }));
    expect(discovery.problems).toEqual([]);
    expect(discovery.userConfigsSkipped).toEqual([]);
    const servers = byName(discovery);
    expect(servers["devin-local"]?.source).toEqual({ client: "devin", file: ".devin/mcp_config.local.json", scope: "local" });
    expect(servers["devin-local-legacy"]?.source).toEqual({ client: "devin", file: ".devin/config.local.json", scope: "local" });
    expect(servers["devin-user"]?.source).toEqual({ client: "devin", file: USER_FILES[0], scope: "user" });
    expect(servers["devin-user-legacy"]?.source).toEqual({ client: "devin", file: USER_FILES[1], scope: "user" });
    expect(servers["devin-user"]?.transport).toMatchObject({ type: "http", url: "https://mcp.example.com/devin/user" });
    // The project's own file is still read, first.
    expect(servers["devin-http"]?.source.scope).toBe("project");
  });
});

describe("each Devin file with a byte order mark, CRLF, or broken", () => {
  /** Where the file goes (`~` for the home directory), and the fixture it is a copy of. */
  const FILES: Array<[string, string]> = [
    [".devin/mcp_config.json", join(PROJECT, ".devin", "mcp_config.json")],
    [".devin/config.json", join(FIXTURES, "legacy", ".devin", "config.json")],
    [".devin/mcp_config.local.json", join(PROJECT, ".devin", "mcp_config.local.json")],
    [".devin/config.local.json", join(PROJECT, ".devin", "config.local.json")],
    ["~/.config/devin/mcp_config.json", join(HOME, ".config", "devin", "mcp_config.json")],
    ["~/.config/devin/config.json", join(HOME, ".config", "devin", "config.json")],
  ];

  /** A project, and a home directory, holding only `file` with `text`, discovered as a run that reads it would. */
  async function discoverOnly(file: string, text: string): Promise<Discovery> {
    const root = await temporary("nulladrift-devin-one-");
    // Apart, so a file in the home directory is written `~/...` and not as a path in the project.
    const [project, home] = [join(root, "project"), join(root, "home")];
    return withEnv({ HOME: home }, async () => {
      const path = file.startsWith("~/") ? join(home, file.slice(2)) : join(project, file);
      const candidate = candidateConfigFiles(project).find((entry) => entry.path === path);
      expect(candidate?.client).toBe("devin");
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, "utf8");
      return discoverServers(project, [], { userConfigs: candidate?.scope !== "project" });
    });
  }

  for (const [file, fixture] of FILES) {
    it(`${file}: reads a byte order mark and CRLF, and reports a broken file as a problem, not as no servers`, async () => {
      const text = await readFile(fixture, "utf8");
      const plain = await discoverOnly(file, text);
      expect(plain.problems).toEqual([]);
      const names = plain.servers.map((server) => server.name);
      expect(names.length).toBeGreaterThan(0);
      expect(plain.servers.every((server) => server.source.file === file)).toBe(true);

      const windows = await discoverOnly(file, `\uFEFF${text.replace(/\n/g, "\r\n")}`);
      expect(windows.problems).toEqual([]);
      expect(windows.servers.map((server) => server.name)).toEqual(names);

      const cut = await discoverOnly(file, `${text.slice(0, Math.floor(text.length / 2))}\n[unclosed`);
      expect(cut.servers).toEqual([]);
      expect(cut.problems).toEqual([{ file, reason: expect.stringMatching(/not valid JSON/) }]);
      expect(cut.filesRead).toEqual([]);
    });
  }

  it("reads comments and trailing commas", async () => {
    const discovery = await discoverOnly(".devin/mcp_config.json", '// a comment\n{ "mcpServers": { /* one */ "a": { "command": "node", "args": ["a.js"], }, }, }');
    expect(discovery.problems).toEqual([]);
    expect(discovery.servers.map((server) => server.name)).toEqual(["a"]);
  });
});

describe("a Devin entry's shape", () => {
  const parse = (map: Record<string, unknown>, env: Record<string, string> = {}) =>
    parseServerMap({ [CLIENT_MAP_KEY.devin]: map }, CLIENT_MAP_KEY.devin, { client: "devin", file: "f" }, { workspaceFolder: "/work", env, dialect: CLIENT_DIALECT.devin });
  const reasons = async (map: Record<string, unknown>) => (await parse(map)).skipped.map((skip) => [skip.serverName, skip.message]);

  it("refuses a command beside an address, two different addresses, a transport it does not read, and neither", async () => {
    expect(
      await reasons({
        both: { command: "node", url: "https://x.example/mcp" },
        cascade: { command: "node", serverUrl: "https://x.example/mcp" },
        addresses: { url: "https://x.example/mcp", serverUrl: "https://y.example/mcp" },
        stdio: { command: "node", transport: "stdio" },
        neither: { args: ["x"] },
      }),
    ).toEqual([
      ["both", expect.stringMatching(/both `command` and an address, and Devin's documentation does not say/)],
      ["cascade", expect.stringMatching(/both `command` and an address/)],
      ["addresses", expect.stringMatching(/`url` and `serverUrl` to different addresses/)],
      ["stdio", expect.stringMatching(/not a server definition: Devin reads `transport` as http or sse/)],
      ["neither", expect.stringMatching(/not a server definition: it has neither `command` nor `url`/)],
    ]);
  });

  it("reads the same address under both names as one", async () => {
    const parsed = await parse({ a: { url: "https://x.example/mcp", serverUrl: "https://x.example/mcp", transport: "sse" } });
    expect(parsed.skipped).toEqual([]);
    expect(parsed.servers[0]?.transport).toMatchObject({ type: "sse", url: "https://x.example/mcp" });
  });

  it("does not read keys other clients give a meaning to", async () => {
    // `headersHelper` and `envFile` are Claude Code's and VS Code's; Devin ignores them, so they neither refuse the server nor run.
    const parsed = await parse({ a: { url: "https://x.example/mcp", headersHelper: "get-token" }, b: { command: "node", envFile: ".env", cwd: "/elsewhere" } });
    expect(parsed.skipped).toEqual([]);
    expect(parsed.servers.map((server) => server.transport)).toMatchObject([{ type: "http", headers: {} }, { type: "stdio", cwd: undefined }]);
  });

  it("does not fill a ${file:...} placeholder, which reads a file the config names, and says so", async () => {
    const parsed = await parse({ a: { url: "https://x.example/mcp", headers: { Authorization: "Bearer ${file:/home/u/.ssh/id_ed25519}" } } });
    expect(parsed.servers).toEqual([]);
    expect(parsed.skipped.map((skip) => skip.message)).toEqual([expect.stringMatching(/cannot resolve: \$\{file:\/home\/u\/\.ssh\/id_ed25519\}/)]);
  });
});

describe("Devin's placeholders", () => {
  const context = (env: Record<string, string> = { A: "one" }): ExpandContext => ({ workspaceFolder: "/work", env, dialect: "devin" });
  const value = (input: string, field: Parameters<typeof expandField>[2] = "args", env?: Record<string, string>) => expandField(input, context(env), field);

  it("fills ${env:VAR} in command, args, env, url and headers, and nowhere else", () => {
    for (const field of ["command", "args", "env", "url", "headers"] as const) expect(value("${env:A}", field).value).toBe("one");
    for (const field of ["cwd", "oauth"] as const) expect(value("${env:A}", field).value).toBe("${env:A}");
  });

  it("leaves ${VAR}, $VAR and ${workspaceFolder} as text, and an unset ${env:VAR} unresolved", () => {
    expect(value("${A} $A ${workspaceFolder}")).toEqual({ value: "${A} $A ${workspaceFolder}", unresolved: [], refused: [], filled: [] });
    expect(value("${env:MISSING}").unresolved).toEqual(["${env:MISSING}"]);
  });

  it("leaves ${file:...} unresolved, and reads no file", () => {
    expect(value("${file:/etc/hostname}")).toEqual({ value: "${file:/etc/hostname}", unresolved: ["${file:/etc/hostname}"], refused: [], filled: [] });
  });

  it("never fills this run's own credentials", () => {
    const result = value("${env:NULLADRIFT_TOKEN}", "headers", { NULLADRIFT_TOKEN: "collector-secret" });
    expect(result.refused).toEqual(["${env:NULLADRIFT_TOKEN}"]);
    expect(result.value).not.toMatch(/secret/);
  });
});

describe("where Devin's user directory is", () => {
  it("~/.config/devin, under XDG_CONFIG_HOME when it is set, and %APPDATA%\\devin on Windows", () => {
    expect(devinConfigDir("darwin", {}, "/Users/u")).toBe("/Users/u/.config/devin");
    expect(devinConfigDir("linux", {}, "/home/u")).toBe("/home/u/.config/devin");
    expect(devinConfigDir("linux", { XDG_CONFIG_HOME: "/xdg" }, "/home/u")).toBe("/xdg/devin");
    expect(devinConfigDir("darwin", { XDG_CONFIG_HOME: "/xdg" }, "/Users/u")).toBe("/xdg/devin");
    expect(devinConfigDir("win32", { APPDATA: "C:/Users/u/AppData/Roaming" }, "C:/Users/u")).toBe(join("C:/Users/u/AppData/Roaming", "devin"));
    expect(devinConfigDir("win32", {}, "C:/Users/u")).toBe(join("C:/Users/u", "AppData", "Roaming", "devin"));
  });
});

describe("init with only .devin/mcp_config.json", () => {
  const options = (root: string): CommonOptions => ({
    projectRoot: root,
    lockPath: join(root, "mcp.lock"),
    configFiles: [],
    timeoutMs: 20_000,
    allowUnreachable: false,
    format: "human",
    provenance: false,
  });

  /** What `run` returns, and everything it printed. */
  async function quietly<T>(run: () => Promise<T>): Promise<{ result: T; printed: string }> {
    const printed: string[] = [];
    const capture = (chunk: unknown) => (printed.push(String(chunk)), true);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture);
    try {
      return { result: await run(), printed: printed.join("") };
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  }

  it(
    "pins its servers with no flags, as generic, with the file that says they are Devin's",
    async () => {
      const root = await temporary("nulladrift-devin-init-");
      await mkdir(join(root, ".devin"), { recursive: true });
      await writeFile(
        join(root, ".devin", "mcp_config.json"),
        `// Devin\n{ "mcpServers": { "wire": { "command": ${JSON.stringify(process.execPath)}, "args": [${JSON.stringify(SERVER)}], }, }, }`,
        "utf8",
      );
      const { result: code } = await withEnv({ HOME: join(root, "home") }, () => quietly(() => runInit(options(root))));
      expect(code).toBe(EXIT_CLEAN);
      const lock = await readLockfile(join(root, "mcp.lock"));
      expect(serverIn(lock, "wire")?.source).toEqual({ client: "generic", file: ".devin/mcp_config.json", scope: "project" });
      expect(serverIn(lock, "wire")?.tools?.length).toBeGreaterThan(0);
    },
    60_000,
  );

  it("stops on a broken one as an unfinished audit, never as no servers found", async () => {
    const root = await temporary("nulladrift-devin-init-");
    await mkdir(join(root, ".devin"), { recursive: true });
    await writeFile(join(root, ".devin", "mcp_config.json"), '{ "mcpServers": { "wire": { "command": "node" }', "utf8");
    const { result: code, printed } = await withEnv({ HOME: join(root, "home") }, () => quietly(() => runInit(options(root))));
    expect(code).toBe(EXIT_INCOMPLETE);
    expect(printed).toContain(".devin/mcp_config.json");
    expect(printed).toMatch(/not valid JSON/);
    expect(printed).not.toMatch(/No MCP servers/);
  });
});
