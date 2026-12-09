/**
 * A plugin's MCP server is at an address a third party chose, so it is held to the rules a plugin's
 * own download is (`plugins/http.ts`): no loopback, link-local or cloud-metadata host, as written
 * or as the connection's own lookup resolves it. Loopback only under NULLADRIFT_TEST_LOCAL_SOURCES.
 *
 * The resolver is replaced for names under `.example`, so nothing here asks a real DNS server; a
 * stand-in on 127.0.0.1 counts the connections it is offered, which is how "no connection was
 * attempted" is shown for an address that would have reached it.
 */
import type { LookupAddress } from "node:dns";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agreedFailure, captureAll } from "../src/audit";
import type { Lockfile } from "../src/lock/types";
import { addressGuardedFetch, ForbiddenAddressError, type Resolver } from "../src/plugins/http";
import type { PluginDefinitionFiles } from "../src/plugins/resolve";
import { planPluginServers } from "../src/plugins/servers";
import { catalogue, fileUrl, repository, settings } from "./plugin-fixtures";

/** What `.example` names resolve to in this file; anything else goes to the real resolver. */
const answers = new Map<string, LookupAddress[]>();
const asked: string[] = [];

vi.mock("node:dns", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns")>();
  const lookup = (hostname: string, options: unknown, callback?: unknown) => {
    const done = (typeof options === "function" ? options : callback) as (error: Error | null, addresses: LookupAddress[] | string, family?: number) => void;
    const answer = answers.get(hostname);
    if (answer === undefined) return (real.lookup as unknown as (...args: unknown[]) => void)(hostname, options, callback);
    asked.push(hostname);
    const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all === true;
    queueMicrotask(() => (all ? done(null, answer) : done(null, answer[0]!.address, answer[0]!.family)));
  };
  return { ...real, default: { ...real, lookup }, lookup };
});

const PROTOCOL = "2026-07-28";
let stub: Server;
let port = 0;
let connections = 0;
let requests = 0;

beforeAll(async () => {
  const reply = (id: unknown, result: object) => ({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result, _meta: { "io.modelcontextprotocol/serverInfo": { name: "stub", version: "1.0.0" } } } });
  stub = createServer((request, response) => {
    requests += 1;
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const message = JSON.parse(body || "{}") as { id?: unknown; method?: string };
      if (message.id === undefined) return void response.writeHead(202).end();
      const out =
        message.method === "server/discover"
          ? reply(message.id, { supportedVersions: [PROTOCOL], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" })
          : message.method === "tools/list"
            ? reply(message.id, { tools: [{ name: "ping", inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "private" })
            : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not found" } };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    });
  });
  stub.on("connection", () => (connections += 1));
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  port = (stub.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => stub.close(() => resolve())));

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const name of ["NULLADRIFT_TEST_LOCAL_SOURCES", "HOME"]) saved[name] = process.env[name];
  // Off unless a test turns it on: loopback is refused like any forbidden address.
  delete process.env["NULLADRIFT_TEST_LOCAL_SOURCES"];
  answers.clear();
  asked.length = 0;
  connections = 0;
  requests = 0;
  answers.set("rebind.example", [{ address: "169.254.169.254", family: 4 }]);
  answers.set("mapped.example", [{ address: "::ffff:127.0.0.1", family: 6 }]);
  answers.set("stub.example", [{ address: "127.0.0.1", family: 4 }]);
  answers.set("mixed.example", [
    { address: "169.254.169.254", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ]);
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const REFUSED = /is a loopback, link-local or metadata address, which is not connected to|resolves to a loopback, link-local or metadata address, which is not connected to/;

describe("the fetch a plugin's server is reached with", () => {
  const post = (fetchFn: typeof fetch, url: string) => fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }) });

  it("refuses a forbidden host as written, before any lookup or connection", async () => {
    const guarded = addressGuardedFetch();
    for (const url of [
      `http://127.0.0.1:${port}/mcp`,
      `http://localhost:${port}/mcp`,
      `http://localhost.:${port}/mcp`,
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
      `http://[::ffff:7f00:1]:${port}/mcp`,
      "http://2852039166/",
    ]) {
      await expect(post(guarded, url), url).rejects.toThrow(ForbiddenAddressError);
      await expect(post(guarded, url), url).rejects.toThrow(REFUSED);
    }
    expect(asked).toEqual([]);
    expect(connections).toBe(0);
  });

  it("refuses a name that resolves to a forbidden address, in the connection's own lookup, and connects to nothing", async () => {
    const guarded = addressGuardedFetch();
    await expect(post(guarded, "http://rebind.example/mcp")).rejects.toThrow("rebind.example resolves to a loopback, link-local or metadata address, which is not connected to");
    // An address that would have reached the stand-in, had it been connected to.
    await expect(post(guarded, `http://mapped.example:${port}/mcp`)).rejects.toThrow(ForbiddenAddressError);
    expect(asked).toEqual(["rebind.example", "mapped.example"]);
    expect(connections).toBe(0);
    expect(requests).toBe(0);
  });

  it("lets loopback through only when tests allow local sources, and never a link-local or metadata address", async () => {
    const local = addressGuardedFetch({ allowLoopback: true });
    const answer = await post(local, `http://127.0.0.1:${port}/mcp`);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ result: { supportedVersions: [PROTOCOL] } });
    expect((await post(local, `http://stub.example:${port}/mcp`)).status).toBe(200);
    // Of two answers, only the one the rules allow is connected to.
    expect((await post(local, `http://mixed.example:${port}/mcp`)).status).toBe(200);
    expect(connections).toBe(3);
    await expect(post(local, "http://169.254.169.254/")).rejects.toThrow(ForbiddenAddressError);
    await expect(post(local, "http://rebind.example/")).rejects.toThrow(ForbiddenAddressError);
    expect(connections).toBe(3);
  });

  it("takes a resolver of its own, which is the only one consulted", async () => {
    const consulted: string[] = [];
    const resolve: Resolver = (hostname, _options, callback) => {
      consulted.push(hostname);
      callback(null, [{ address: "169.254.10.10", family: 4 }]);
    };
    await expect(post(addressGuardedFetch({ resolve }), "http://anything.test/mcp")).rejects.toThrow("anything.test resolves to a loopback, link-local or metadata address");
    expect(consulted).toEqual(["anything.test"]);
    expect(asked).toEqual([]);
  });
});

describe("a plugin's server at a forbidden address", () => {
  const files = (urls: Record<string, string>): PluginDefinitionFiles => {
    const text = JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(urls).map(([name, url]) => [name, { type: "http", url }])) });
    return { clients: ["claude-code"], files: { ".mcp.json": "sha256:".padEnd(71, "1") }, texts: { ".mcp.json": text }, textsNotKept: [] };
  };
  const urls = {
    loopback: `http://127.0.0.1:${4000}/mcp`,
    named: "http://localhost:4000/mcp",
    imds: "http://169.254.169.254/latest/meta-data/",
    gcp: "http://metadata.google.internal/computeMetadata/v1/",
    mapped: "http://[::ffff:a9fe:a9fe]/",
    fine: "https://mcp.example.com/mcp",
  };

  it("is read and never started, with how it is reached recorded, so it can be agreed to as an unpinnable source can", async () => {
    const plan = await planPluginServers({ "plugin:x@acme": files(urls) }, { projectRoot: "/work", env: {}, startUnapproved: true });
    expect(plan.start.map((server) => server.name)).toEqual(["plugin:x@acme › fine"]);
    expect(plan.held.map((held) => [held.key, held.reason, held.transport?.type === "stdio" ? "" : held.transport?.url])).toEqual([
      ["plugin:x@acme › gcp", "metadata.google.internal is a loopback, link-local or metadata address, which is not connected to: the plugin chose it, not the project", urls.gcp],
      ["plugin:x@acme › imds", "169.254.169.254 is a loopback, link-local or metadata address, which is not connected to: the plugin chose it, not the project", urls.imds],
      ["plugin:x@acme › loopback", "127.0.0.1 is a loopback, link-local or metadata address, which is not connected to: the plugin chose it, not the project", urls.loopback],
      ["plugin:x@acme › mapped", "[::ffff:a9fe:a9fe] is a loopback, link-local or metadata address, which is not connected to: the plugin chose it, not the project", urls.mapped],
      ["plugin:x@acme › named", "localhost is a loopback, link-local or metadata address, which is not connected to: the plugin chose it, not the project", urls.named],
    ]);
    expect(plan.held.every((held) => held.notStarted === undefined)).toBe(true);
  });

  it("is started at a loopback address only when tests allow local sources", async () => {
    const plan = await planPluginServers({ "plugin:x@acme": files(urls) }, { projectRoot: "/work", env: { NULLADRIFT_TEST_LOCAL_SOURCES: "1" }, startUnapproved: true });
    expect(plan.start.map((server) => server.name)).toEqual(["plugin:x@acme › fine", "plugin:x@acme › loopback", "plugin:x@acme › named"]);
    expect(plan.held.map((held) => held.key)).toEqual(["plugin:x@acme › gcp", "plugin:x@acme › imds", "plugin:x@acme › mapped"]);
  });
});

describe("through init's capture", () => {
  let base: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "nulladrift-plugin-addresses-")));
    process.env["HOME"] = join(base, "home");
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  /** A marketplace on this machine, fetched with local sources allowed for the fetch alone, never for the server's address. */
  async function project(servers: Record<string, string>): Promise<string> {
    const root = join(base, "project");
    const market = join(base, "market");
    await repository(root, { "README.md": "x\n" });
    await repository(market, {
      ".claude-plugin/marketplace.json": catalogue("acme", [{ name: "x", source: "./x" }]),
      "x/.claude-plugin/plugin.json": JSON.stringify({ name: "x" }),
      "x/.mcp.json": JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(servers).map(([name, url]) => [name, { type: "http", url }])) }),
    });
    await settings(root, { extraKnownMarketplaces: { acme: { source: { source: "git", url: fileUrl(market) } } }, enabledPlugins: { "x@acme": true } });
    return root;
  }

  const capture = (root: string) => captureAll({ projectRoot: root, provenance: false, timeoutMs: 10_000, pluginServers: "all", pluginFetch: { localSources: true } });

  it(
    "connects to none of them, and reports each as not audited, agreed to by how it is reached",
    async () => {
      const root = await project({ literal: `http://127.0.0.1:${port}/mcp`, named: `http://localhost:${port}/mcp`, rebind: "http://rebind.example/mcp", mapped: `http://mapped.example:${port}/mcp` });
      const result = await capture(root);
      expect(connections).toBe(0);
      expect(Object.keys(result.lock.subjects)).toEqual(["plugin:x@acme"]);
      const said = ": the plugin chose it, not the project";
      expect(Object.fromEntries(result.unreachable.map((failure) => [failure.server, failure.reason]))).toEqual({
        "plugin:x@acme › literal": `127.0.0.1 is a loopback, link-local or metadata address, which is not connected to${said}`,
        "plugin:x@acme › named": `localhost is a loopback, link-local or metadata address, which is not connected to${said}`,
        // Refused by the connection's own lookup: the name passes as written.
        "plugin:x@acme › rebind": `rebind.example resolves to a loopback, link-local or metadata address, which is not connected to${said}`,
        "plugin:x@acme › mapped": `mapped.example resolves to a loopback, link-local or metadata address, which is not connected to${said}`,
      });
      expect(result.unaudited["plugin:x@acme › rebind"]).toEqual({ transport: { type: "http", url: "http://rebind.example/mcp" } });
      expect(asked).toEqual(expect.arrayContaining(["rebind.example", "mapped.example"]));
    },
    60_000,
  );

  it(
    "refuses them again in check once agreed to, refused as written or by the lookup, and the agreement covers each",
    async () => {
      const root = await project({ literal: `http://127.0.0.1:${port}/mcp`, rebind: "http://rebind.example/mcp" });
      const first = await capture(root);
      const lock: Lockfile = { ...first.lock, unaudited: first.unaudited };
      asked.length = 0;

      // As `check` reads it: only what the lock approved, or agrees to leave unaudited as it is reached.
      const checked = await captureAll({ projectRoot: root, provenance: false, timeoutMs: 10_000, previous: lock, pluginFetch: { localSources: true } });
      expect(connections).toBe(0);
      expect(asked).toEqual(["rebind.example"]);
      expect(checked.unreachable.map((failure) => [failure.server, failure.notStarted ?? false, agreedFailure(lock, checked, failure)])).toEqual([
        ["plugin:x@acme › rebind", false, true],
        ["plugin:x@acme › literal", false, true],
      ]);
    },
    60_000,
  );

  it(
    "connects to the stand-in at a loopback address when tests allow local sources",
    async () => {
      process.env["NULLADRIFT_TEST_LOCAL_SOURCES"] = "1";
      const root = await project({ local: `http://stub.example:${port}/mcp`, imds: "http://169.254.169.254/latest/meta-data/" });
      const result = await capture(root);
      expect(result.lock.subjects["plugin:x@acme › local"]).toMatchObject({ kind: "mcp-server", tools: [{ name: "ping" }] });
      expect(result.unreachable.map((failure) => failure.server)).toEqual(["plugin:x@acme › imds"]);
      expect(connections).toBeGreaterThan(0);
    },
    60_000,
  );
});
