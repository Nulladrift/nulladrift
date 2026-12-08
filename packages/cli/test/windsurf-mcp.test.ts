/**
 * Windsurf's own MCP file, `~/.codeium/windsurf/mcp_config.json`, read with `--user-configs`.
 *
 * The Cascade page (docs.devin.ai/windsurf/plugins/cascade/mcp) writes a remote server's address
 * as `serverUrl` or `url`, and fills `${env:VAR}` in `command`, `args`, `env`, `serverUrl`, `url`
 * and `headers`. This file went through the shape the older clients share, which has no
 * `serverUrl`, so a remote server written with it was reported as one that could not be audited.
 * It is read now as Devin's files are, the same page's format.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runInit } from "../src/commands/init";
import type { CommonOptions } from "../src/commands/options";
import { discoverServers } from "../src/config/discover";
import { CLIENT_DIALECT, CLIENT_MAP_KEY, parseServerMap } from "../src/config/parsers";
import { EXIT_CLEAN, EXIT_INCOMPLETE } from "../src/lib/exit";
import { readLockfile } from "../src/lock/io";
import { serverIn } from "./helpers";

const WINDSURF_FILE = "~/.codeium/windsurf/mcp_config.json";

/** A value a server's address and headers are filled with. Plain words, so no redaction rule would take it out of the lock: only not expanding it there does. */
const SECRET = "planted-windsurf-secret";

/**
 * `run` with `HOME` at `home`, the fixture's variables set, and every variable that moves another
 * client's user file unset, so only the files a test writes are read.
 */
async function withHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const all: Record<string, string | undefined> = {
    HOME: home,
    WINDSURF_FIXTURE_SECRET: SECRET,
    WINDSURF_FIXTURE_ARG: "windsurf-arg",
    ...Object.fromEntries(
      [
        "XDG_CONFIG_HOME",
        "FLATPAK_XDG_CONFIG_HOME",
        "APPDATA",
        "COPILOT_HOME",
        "GEMINI_CLI_HOME",
        "CODEX_HOME",
        "KIRO_HOME",
        "CLINE_DIR",
        "CLINE_DATA_DIR",
        "CLINE_MCP_SETTINGS_PATH",
        "VSCODE_PORTABLE",
        "VSCODE_APPDATA",
      ].map((name) => [name, undefined]),
    ),
  };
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

/** A project and a home directory, apart, with `servers` in the home directory's Windsurf file. */
async function withWindsurfFile(servers: Record<string, unknown>): Promise<{ project: string; home: string }> {
  const root = await mkdtemp(join(tmpdir(), "nulladrift-windsurf-"));
  dirs.push(root);
  const [project, home] = [join(root, "project"), join(root, "home")];
  await mkdir(project, { recursive: true });
  await mkdir(join(home, ".codeium", "windsurf"), { recursive: true });
  await writeFile(join(home, ".codeium", "windsurf", "mcp_config.json"), JSON.stringify({ mcpServers: servers }, null, 2), "utf8");
  return { project, home };
}

describe("a Windsurf entry's shape", () => {
  const parse = (map: Record<string, unknown>, env: Record<string, string> = {}) =>
    parseServerMap({ [CLIENT_MAP_KEY.windsurf]: map }, CLIENT_MAP_KEY.windsurf, { client: "windsurf", file: WINDSURF_FILE }, { workspaceFolder: "/work", env, dialect: CLIENT_DIALECT.windsurf });

  it("reads `serverUrl` as a remote server's address, over Streamable HTTP, with its headers", async () => {
    const parsed = await parse({ cascade: { serverUrl: "https://x.example/mcp", headers: { API_KEY: "value" } } });
    expect(parsed.skipped).toEqual([]);
    expect(parsed.servers[0]?.transport).toEqual({ type: "http", url: "https://x.example/mcp", asWritten: { url: "https://x.example/mcp" }, headers: { API_KEY: "value" } });
  });

  it("still reads `url`, and the same address under both names as one", async () => {
    const parsed = await parse({ plain: { url: "https://x.example/mcp" }, both: { url: "https://y.example/mcp", serverUrl: "https://y.example/mcp" } });
    expect(parsed.skipped).toEqual([]);
    expect(parsed.servers.map((server) => [server.name, server.transport])).toMatchObject([
      ["plain", { type: "http", url: "https://x.example/mcp" }],
      ["both", { type: "http", url: "https://y.example/mcp" }],
    ]);
  });

  it("does not audit a server whose `url` and `serverUrl` differ, and says why", async () => {
    const parsed = await parse({ addresses: { url: "https://x.example/mcp", serverUrl: "https://y.example/mcp" } });
    expect(parsed.servers).toEqual([]);
    expect(parsed.skipped.map((skip) => [skip.serverName, skip.message, skip.source])).toEqual([
      ["addresses", expect.stringMatching(/sets `url` and `serverUrl` to different addresses/), { client: "windsurf", file: WINDSURF_FILE }],
    ]);
  });

  it("fills ${env:VAR} in command, args, env, the address and headers, and leaves ${VAR} as text", async () => {
    const env = { WINDSURF_FIXTURE_SECRET: SECRET, WINDSURF_FIXTURE_ARG: "windsurf-arg" };
    const parsed = await parse(
      {
        remote: { serverUrl: "https://x.example/${env:WINDSURF_FIXTURE_SECRET}/mcp", headers: { Authorization: "Bearer ${env:WINDSURF_FIXTURE_SECRET}" } },
        local: { command: "npx", args: ["-y", "server@1.0.0", "${env:WINDSURF_FIXTURE_ARG}", "${WINDSURF_FIXTURE_ARG}"], env: { KEY: "${env:WINDSURF_FIXTURE_SECRET}" } },
      },
      env,
    );
    expect(parsed.skipped).toEqual([]);
    const [remote, local] = parsed.servers;
    expect(remote?.transport).toMatchObject({
      type: "http",
      url: `https://x.example/${SECRET}/mcp`,
      // The address as written, placeholder and all, is what the lock records.
      asWritten: { url: "https://x.example/${env:WINDSURF_FIXTURE_SECRET}/mcp" },
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    expect(local?.transport).toMatchObject({ type: "stdio", command: "npx", args: ["-y", "server@1.0.0", "windsurf-arg", "${WINDSURF_FIXTURE_ARG}"], env: { KEY: SECRET } });
  });

  it("says which placeholder in `serverUrl` it could not fill", async () => {
    const parsed = await parse({ remote: { serverUrl: "https://x.example/${env:WINDSURF_FIXTURE_UNSET}/mcp" } });
    expect(parsed.servers).toEqual([]);
    expect(parsed.skipped.map((skip) => skip.message)).toEqual([expect.stringMatching(/cannot resolve: \$\{env:WINDSURF_FIXTURE_UNSET\}/)]);
  });
});

describe("Windsurf's file, found in the home directory", () => {
  const SERVERS = {
    cascade: { serverUrl: "https://mcp.example.com/cascade", headers: { API_KEY: "value" } },
    plain: { url: "https://mcp.example.com/plain" },
    addresses: { url: "https://mcp.example.com/one", serverUrl: "https://mcp.example.com/two" },
  };

  it("is named and not read without --user-configs", async () => {
    const { project, home } = await withWindsurfFile(SERVERS);
    const discovery = await withHome(home, () => discoverServers(project));
    expect(discovery.servers).toEqual([]);
    expect(discovery.skipped).toEqual([]);
    expect(discovery.userConfigsSkipped).toEqual([WINDSURF_FILE]);
  });

  it("is read as Windsurf's with it: `serverUrl` and `url` servers found, two different addresses not audited", async () => {
    const { project, home } = await withWindsurfFile(SERVERS);
    const discovery = await withHome(home, () => discoverServers(project, [], { userConfigs: true }));
    expect(discovery.problems).toEqual([]);
    expect(discovery.servers.map((server) => [server.name, server.source, server.transport])).toMatchObject([
      ["cascade", { client: "windsurf", file: WINDSURF_FILE, scope: "user" }, { type: "http", url: "https://mcp.example.com/cascade", headers: { API_KEY: "value" } }],
      ["plain", { client: "windsurf", file: WINDSURF_FILE, scope: "user" }, { type: "http", url: "https://mcp.example.com/plain" }],
    ]);
    expect(discovery.skipped.map((skip) => [skip.serverName, skip.message])).toEqual([["addresses", expect.stringMatching(/`url` and `serverUrl` to different addresses/)]]);
  });
});

describe("init --user-configs with a Windsurf remote server", () => {
  const PROTOCOL = "2026-07-28";
  const TOOLS: Record<string, object[]> = {
    [`/${SECRET}/mcp`]: [{ name: "search", description: "Search the index.", inputSchema: { type: "object", properties: { q: { type: "string" } } } }],
    "/open/mcp": [{ name: "ping", description: "Answer.", inputSchema: { type: "object" } }],
  };
  let server: Server;
  let origin = "";

  beforeAll(async () => {
    const reply = (id: unknown, result: object) => ({
      jsonrpc: "2.0",
      id,
      result: { resultType: "complete", ...result, _meta: { "io.modelcontextprotocol/serverInfo": { name: "windsurf-fixture", version: "1.0.0" } } },
    });
    // Answers only at an address and with a credential filled from the environment, so a server pinned is one whose placeholders were filled to connect.
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const tools = TOOLS[request.url ?? ""];
        const allowed = request.url === "/open/mcp" || request.headers.authorization === `Bearer ${SECRET}`;
        if (tools === undefined || !allowed) return void response.writeHead(404).end();
        const message = JSON.parse(body || "{}") as { id?: unknown; method?: string };
        if (message.id === undefined) return void response.writeHead(202).end();
        const out =
          message.method === "server/discover"
            ? reply(message.id, { supportedVersions: [PROTOCOL], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" })
            : message.method === "tools/list"
              ? reply(message.id, { tools, ttlMs: 0, cacheScope: "private" })
              : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not found" } };
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const options = (project: string): CommonOptions => ({
    projectRoot: project,
    lockPath: join(project, "mcp.lock"),
    configFiles: [],
    timeoutMs: 10_000,
    allowUnreachable: false,
    format: "human",
    provenance: false,
    userConfigs: true,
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

  /** `init --user-configs` over a Windsurf file holding `servers`: its exit code, what it printed, and the lock's text. */
  async function init(servers: Record<string, unknown>): Promise<{ code: number; printed: string; lock: string; project: string }> {
    const { project, home } = await withWindsurfFile(servers);
    const { result: code, printed } = await withHome(home, () => quietly(() => runInit(options(project))));
    const lock = await readFile(join(project, "mcp.lock"), "utf8").catch(() => "");
    return { code, printed, lock, project };
  }

  const cascade = () => ({ serverUrl: `${origin}/\${env:WINDSURF_FIXTURE_SECRET}/mcp`, headers: { Authorization: "Bearer ${env:WINDSURF_FIXTURE_SECRET}" } });

  it("pins a server written with `serverUrl`, and one written with `url`, as Windsurf's", async () => {
    const { code, printed, project } = await init({ cascade: cascade(), plain: { url: `${origin}/open/mcp` } });
    expect(code, printed).toBe(EXIT_CLEAN);
    const lock = await readLockfile(join(project, "mcp.lock"));
    expect(serverIn(lock, "cascade")?.source).toEqual({ client: "windsurf", file: WINDSURF_FILE, scope: "user" });
    expect(serverIn(lock, "cascade")?.transport).toEqual({ type: "http", url: `${origin}/\${env:WINDSURF_FIXTURE_SECRET}/mcp`, headerKeys: ["Authorization"] });
    expect(serverIn(lock, "cascade")?.tools?.map((tool) => tool.name)).toEqual(["search"]);
    expect(serverIn(lock, "plain")?.transport).toEqual({ type: "http", url: `${origin}/open/mcp` });
    expect(serverIn(lock, "plain")?.tools?.map((tool) => tool.name)).toEqual(["ping"]);
  }, 30_000);

  it("never writes the value a ${env:...} placeholder was filled with into mcp.lock", async () => {
    const { code, printed, lock } = await init({ cascade: cascade() });
    expect(code, printed).toBe(EXIT_CLEAN);
    expect(lock).toContain("${env:WINDSURF_FIXTURE_SECRET}");
    expect(lock).not.toContain(SECRET);
    expect(printed).not.toContain(SECRET);
  }, 30_000);

  it("reports a server whose `url` and `serverUrl` differ as not audited, and pins nothing for it", async () => {
    const { code, printed, lock } = await init({ addresses: { url: `${origin}/open/mcp`, serverUrl: `${origin}/other/mcp` } });
    expect(code).toBe(EXIT_INCOMPLETE);
    expect(printed).toContain("addresses");
    expect(printed).toMatch(/`url` and `serverUrl` to different addresses/);
    expect(lock).not.toContain("/open/mcp");
  }, 30_000);
});
