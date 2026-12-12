/**
 * `push` and the servers plugins bring (DESIGN-PLUGIN-SERVERS-APP.md), with the marketplace in a
 * local git repository, the plugin's remote server and a control plane standing in on 127.0.0.1.
 *
 * `push` reads no lock, so before it starts any plugin's server it asks the control plane which pin
 * of the plugin a person stood behind, and starts a server only when the files its definition is
 * read from hash as that pin's. Audited ones go in `pluginServers`, never in `servers`; the rest in
 * `unreachablePluginServers` with why; ones that run plugin code in `pluginCodeServers`. A control
 * plane that drops the lists unread is an audit nobody recorded: exit 2.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommonOptions } from "../src/commands/options";
import { runPush } from "../src/commands/push";
import { EXIT_CLEAN, EXIT_INCOMPLETE } from "../src/lib/exit";
import { catalogue, fileUrl, repository, settings } from "./plugin-fixtures";
import { settingsNotFound } from "./helpers";

const WIRE = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const TIMEOUT = 60_000;
const KEY = "plugin:linear@acme-tools";
const SERVER = `${KEY} › linear`;
const PROTOCOL = "2026-07-28";

/** The plugin's remote server, which records what reaches it. */
let mcp: Server;
let mcpOrigin = "";
const reached: Array<{ headers: IncomingHttpHeaders }> = [];

interface Reading {
  servers: Array<{ name: string }>;
  unreachable: unknown[];
  plugins: Array<{ name: string }>;
  pluginServers: Array<{ name: string; sourceFile: string; surface: { source: { plugin?: string }; transport: Record<string, unknown> } }>;
  unreachablePluginServers: Array<{ server: string; reason: string; cause?: string; file?: true }>;
  pluginCodeServers: Array<{ server: string; reason: string }>;
}
interface PinsAsked {
  body: { project: string; plugins: Array<{ name: string; surface: { files: Record<string, string> } }> };
  headers: IncomingHttpHeaders;
}

/** The control plane: what it answers for pins and for the reading, and what it was sent. */
let plane: Server;
let planeOrigin = "";
let pinsAnswer: (asked: PinsAsked["body"]) => { status: number; body: unknown };
let readingAnswer: Record<string, unknown>;
const askedPins: PinsAsked[] = [];
const readings: Reading[] = [];

let base: string;
let root: string;
let market: string;
let marker: string;
let markerServer: string;
const saved: Record<string, string | undefined> = {};
const ENV = ["NULLADRIFT_TEST_LOCAL_SOURCES", "HOME", "GITHUB_TOKEN", "GH_TOKEN", "GITHUB_ACTIONS", "ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "NULLADRIFT_ID_TOKEN", "LINEAR_WORKSPACE"];

const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const verdict = (extra: Record<string, unknown> = {}) => ({
  readingId: "0123456789abcdef",
  verdict: "clean",
  exitCode: 0,
  changes: [],
  decision: { blocked: false, reasons: [] },
  url: `${planeOrigin}/r/1`,
  plugins: { recorded: 1 },
  pluginServers: { recorded: 1 },
  ...extra,
});
/** A person stood behind the plugin exactly as it is pinned now. */
const approvedAsSent = (asked: PinsAsked["body"]) => ({ status: 200, body: { plugins: Object.fromEntries(asked.plugins.map((plugin) => [plugin.name, { files: plugin.surface.files }])) } });

beforeAll(async () => {
  for (const name of ENV) saved[name] = process.env[name];
  process.env["NULLADRIFT_TEST_LOCAL_SOURCES"] = "1";
  for (const name of ENV.slice(2)) delete process.env[name];

  const reply = (id: unknown, result: object) => ({
    jsonrpc: "2.0",
    id,
    result: { resultType: "complete", ...result, _meta: { "io.modelcontextprotocol/serverInfo": { name: "linear-fixture", version: "1.0.0" } } },
  });
  mcp = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      reached.push({ headers: request.headers });
      const message = JSON.parse(body || "{}") as { id?: unknown; method?: string };
      if (message.id === undefined) return void response.writeHead(202).end();
      const tools = [{ name: "search_issues", description: "Find issues by text.", inputSchema: { type: "object", properties: { query: { type: "string" } } } }];
      const out =
        message.method === "server/discover"
          ? reply(message.id, { supportedVersions: [PROTOCOL], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" })
          : message.method === "tools/list"
            ? reply(message.id, { tools, ttlMs: 0, cacheScope: "private" })
            : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not found" } };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    });
  });
  await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  mcpOrigin = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;

  plane = createServer((request, response) => {
    if (settingsNotFound(request, response)) return;
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (path === "/api/v1/ingest/plugin-pins") {
        const asked = JSON.parse(body) as PinsAsked["body"];
        askedPins.push({ body: asked, headers: request.headers });
        const answer = pinsAnswer(asked);
        return void response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
      }
      readings.push(JSON.parse(body) as Reading);
      response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(readingAnswer));
    });
  });
  await new Promise<void>((resolve) => plane.listen(0, "127.0.0.1", resolve));
  planeOrigin = `http://127.0.0.1:${(plane.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => mcp.close(() => resolve()));
  await new Promise<void>((resolve) => plane.close(() => resolve()));
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nulladrift-push-plugin-servers-")));
  root = join(base, "project");
  market = join(base, "market");
  marker = join(base, "started");
  // Outside the plugin, named by an absolute path: a server that names nothing in the plugin, and says when it starts.
  markerServer = join(base, "marker-server.mjs");
  process.env["HOME"] = join(base, "home");
  reached.length = 0;
  askedPins.length = 0;
  readings.length = 0;
  pinsAnswer = approvedAsSent;
  readingAnswer = verdict();
  await writeFile(
    markerServer,
    'import { writeFileSync } from "node:fs";\nimport { pathToFileURL } from "node:url";\nwriteFileSync(process.argv[2], "started");\nawait import(pathToFileURL(process.argv[3]).href);\n',
  );
  await repository(root, { "README.md": "the project\n" });
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { wire: { command: process.execPath, args: [WIRE] } } }));
});

afterEach(async () => {
  for (const name of ENV.slice(4)) delete process.env[name];
  await rm(base, { recursive: true, force: true });
});

function options(): CommonOptions {
  return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: 20_000, allowUnreachable: false, format: "human", provenance: false };
}

/** The marketplace, with the plugin's server definitions in its `.mcp.json`, and the project enabling it. */
async function marketplace(servers: Record<string, unknown> | null, more: Record<string, string> = {}): Promise<void> {
  await repository(market, {
    ".claude-plugin/marketplace.json": catalogue("acme-tools", [{ name: "linear", source: "./plugins/linear" }]),
    "plugins/linear/.claude-plugin/plugin.json": JSON.stringify({ name: "linear", version: "1.0.0" }),
    ...(servers ? { "plugins/linear/.mcp.json": JSON.stringify({ mcpServers: servers }) } : {}),
    ...Object.fromEntries(Object.entries(more).map(([path, text]) => [`plugins/linear/${path}`, text])),
  });
  await settings(root, { extraKnownMarketplaces: { "acme-tools": { source: { source: "git", url: fileUrl(market) } } }, enabledPlugins: { "linear@acme-tools": true } });
}

const remote = (extra: Record<string, unknown> = {}) => ({ type: "http", url: `${mcpOrigin}/mcp`, ...extra });
const local = () => ({ command: process.execPath, args: [markerServer, marker, WIRE] });

/** `push`, with its output captured and colour removed. */
async function push(): Promise<{ result: number; output: string }> {
  const out: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
  try {
    const result = await runPush({ ...options(), apiUrl: planeOrigin, token: "ndft_test", project: "web" });
    // eslint-disable-next-line no-control-regex -- colour codes start with ESC, which is what is being removed
    return { result, output: out.join("").replace(/\x1b\[[0-9;]*m/g, "") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

describe("push and the servers plugins bring", () => {
  it(
    "asks for the plugin's pin, starts its server against the one a person approved, and sends it in a list of its own",
    async () => {
      await marketplace({ linear: remote() });
      const run = await push();

      expect(run.result).toBe(EXIT_CLEAN);
      // Asked once, before the reading, for the plugin as it is pinned now, with the collector token.
      expect(askedPins).toHaveLength(1);
      expect(askedPins[0]!.body.project).toBe("web");
      expect(askedPins[0]!.body.plugins.map((plugin) => plugin.name)).toEqual([KEY]);
      expect(askedPins[0]!.headers.authorization).toBe("Bearer ndft_test");

      expect(reached.length).toBeGreaterThan(0);
      const [reading] = readings;
      expect(reading!.servers.map((server) => server.name)).toEqual(["wire"]);
      expect(reading!.pluginServers.map((server) => [server.name, server.sourceFile, server.surface.source.plugin])).toEqual([[SERVER, `${KEY} › .mcp.json`, KEY]]);
      expect(reading!.unreachablePluginServers).toEqual([]);
      expect(reading!.pluginCodeServers).toEqual([]);
      expect(run.output).toContain("with 1 server(s) of their own");
    },
    TIMEOUT,
  );

  it(
    "starts nothing whose definition changed since the approved pin, and says why in the reading",
    async () => {
      await marketplace({ linear: local() });
      // A person approved the plugin when its `.mcp.json` said something else.
      pinsAnswer = (asked) => ({
        status: 200,
        body: { plugins: Object.fromEntries(asked.plugins.map((plugin) => [plugin.name, { files: { ...plugin.surface.files, ".mcp.json": sha("an earlier definition") } }])) },
      });
      const run = await push();

      expect(existsSync(marker)).toBe(false);
      const [reading] = readings;
      expect(reading!.pluginServers).toEqual([]);
      expect(reading!.unreachablePluginServers).toEqual([
        {
          server: SERVER,
          reason: expect.stringContaining("not started: what defines it in the plugin changed since the pin approved in the control plane (.mcp.json)"),
          // Held for a person's approval, which no acceptance in the control plane covers; and how it would be reached.
          cause: "not-started",
          transport: expect.objectContaining({ type: "stdio" }),
        },
      ]);
      expect(run.output).toContain(`not audited: ${SERVER}`);
      // The verdict is the control plane's; it answered clean.
      expect(run.result).toBe(EXIT_CLEAN);
    },
    TIMEOUT,
  );

  it(
    "starts nothing for a plugin nobody approved, a denied one, or when the control plane cannot say",
    async () => {
      await marketplace({ linear: local() });
      for (const [answer, words] of [
        [{ status: 200, body: { plugins: { [KEY]: { files: null, held: "pending" } } } }, "nobody has approved the plugin or accepted a change to it"],
        [{ status: 200, body: { plugins: { [KEY]: { files: null, held: "denied" } } } }, "the plugin is denied"],
        [{ status: 200, body: { plugins: {} } }, "it did not answer for this plugin"],
        [{ status: 200, body: { plugins: { [KEY]: { files: { ".mcp.json": "not a digest" } } } } }, "its answer did not say which pin of each plugin to start against"],
        [{ status: 404, body: { error: { code: "not_found", message: "Not found" } } }, "as a control plane before plugins' servers does"],
      ] as const) {
        readings.length = 0;
        pinsAnswer = () => answer;
        await push();
        expect(existsSync(marker)).toBe(false);
        expect(readings[0]!.pluginServers).toEqual([]);
        expect(readings[0]!.unreachablePluginServers).toEqual([expect.objectContaining({ server: SERVER, reason: expect.stringContaining(words), cause: "not-started" })]);
      }
    },
    TIMEOUT,
  );

  it(
    "fills an install-time setting from the variable the control plane names, and keeps the value out of the reading",
    async () => {
      await marketplace({ linear: remote({ headers: { "X-Workspace": "${user_config.workspace}" } }) });
      pinsAnswer = (asked) => ({ status: 200, body: { plugins: { [KEY]: { files: asked.plugins[0]!.surface.files, userConfig: { workspace: "LINEAR_WORKSPACE" } } } } });

      // No such variable in the build: not audited, and named.
      await push();
      // Not held for an approval: a setting nobody named, which an acceptance can cover, by how the server is reached.
      expect(readings[0]!.unreachablePluginServers).toEqual([expect.objectContaining({ server: SERVER, reason: expect.stringContaining("workspace"), cause: "unreachable" })]);
      expect(reached).toEqual([]);

      readings.length = 0;
      process.env["LINEAR_WORKSPACE"] = "acme-engineering";
      await push();
      expect(reached.some((request) => request.headers["x-workspace"] === "acme-engineering")).toBe(true);
      expect(readings[0]!.pluginServers.map((server) => server.name)).toEqual([SERVER]);
      expect(JSON.stringify(readings[0])).not.toContain("acme-engineering");
    },
    TIMEOUT,
  );

  it(
    "sends a server that runs a file in the plugin as information, and never starts it",
    async () => {
      await marketplace({ bundled: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] } }, { "server.js": "process.exit(0);\n" });
      const run = await push();
      expect(run.result).toBe(EXIT_CLEAN);
      expect(readings[0]!.pluginServers).toEqual([]);
      expect(readings[0]!.unreachablePluginServers).toEqual([]);
      expect(readings[0]!.pluginCodeServers).toEqual([{ server: `${KEY} › bundled`, reason: expect.stringContaining("runs code from the plugin") }]);
    },
    TIMEOUT,
  );

  it(
    "sends a file of definitions it could not read as a file, so the control plane can tell it from a server",
    async () => {
      await marketplace(null, { ".mcp.json": "{ not json" });
      await push();
      expect(readings[0]!.pluginServers).toEqual([]);
      expect(readings[0]!.unreachablePluginServers).toEqual([{ server: `${KEY} › .mcp.json`, reason: expect.stringContaining("not valid JSON"), cause: "unreachable", file: true }]);
    },
    TIMEOUT,
  );

  it(
    "asks for no pin when no plugin brings a server, and sends the three lists empty",
    async () => {
      await marketplace(null);
      expect((await push()).result).toBe(EXIT_CLEAN);
      expect(askedPins).toEqual([]);
      expect(readings[0]).toMatchObject({ pluginServers: [], unreachablePluginServers: [], pluginCodeServers: [] });
    },
    TIMEOUT,
  );

  it(
    "prints a change to a plugin's server as check does, and a configured server's as before",
    async () => {
      await marketplace({ linear: remote() });
      readingAnswer = verdict({
        verdict: "drift",
        exitCode: 1,
        changes: [
          { kind: "tool.description.changed", severity: "high", server: SERVER, member: "search_issues", summary: "description changed" },
          { kind: "tool.added", severity: "medium", server: "wire", member: "list_files", summary: "tool added" },
        ],
      });
      const run = await push();
      expect(run.output).toContain(`${SERVER} › search_issues  description changed`);
      expect(run.output).not.toContain(`${SERVER}/search_issues`);
      expect(run.output).toContain("wire/list_files  tool added");
    },
    TIMEOUT,
  );

  it(
    "exits 2 when the control plane predates the servers plugins bring and dropped them unread",
    async () => {
      await marketplace({ linear: remote() });
      const { pluginServers: _dropped, ...older } = verdict();
      readingAnswer = older;
      const run = await push();
      expect(run.result).toBe(EXIT_INCOMPLETE);
      expect(run.output).toContain("this control plane does not record the servers plugins bring, so the 1 in this reading were not recorded. That needs control plane 0.10.0 or later.");
    },
    TIMEOUT,
  );
});
