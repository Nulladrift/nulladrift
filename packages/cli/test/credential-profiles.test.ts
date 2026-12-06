/**
 * Credential profiles: one configured server read again with another credential.
 *
 * The fixture lists tools the way GitHub's MCP server does, by the credential it is shown: one
 * tool to the low token, two to the high one. That server was read for real when this was built
 * (25 tools to a classic token with no scopes, 46 to one with `repo` and `read:org`); this is the
 * same behaviour, small enough to change in a test.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyInputFromLock } from "@nulladrift/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { captureAll, compareWithLock } from "../src/audit";
import { discoverServers } from "../src/config/discover";
import { profileServers } from "../src/config/profiles";
import { parseLockfile, readLockfile, serializeLockfile, writeLockfile } from "../src/lock/io";
import type { Lockfile, LockPolicy } from "../src/lock/types";
import { serverIn } from "./helpers";

const PROTOCOL = "2026-07-28";
const READ = { name: "read_issue", description: "Read an issue.", inputSchema: { type: "object", properties: { id: { type: "string" } } } };
const WRITE = { name: "create_issue", description: "Open an issue.", inputSchema: { type: "object", properties: { title: { type: "string" } } } };
const DELETE = { name: "delete_repository", description: "Delete a repository.", inputSchema: { type: "object", properties: { repo: { type: "string" } } } };

let server: Server;
let url = "";
/** What the high credential sees beyond the low one. A test changes it to change the server. */
let highOnly: object[] = [WRITE];

beforeAll(async () => {
  const reply = (id: unknown, result: object) => ({
    jsonrpc: "2.0",
    id,
    result: { resultType: "complete", ...result, _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1.0.0" } } },
  });
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const message = JSON.parse(body || "{}") as { id?: unknown; method?: string };
      if (message.id === undefined) return void response.writeHead(202).end();
      const tools = request.headers.authorization === "Bearer high-secret" ? [READ, ...highOnly] : [READ];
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
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

let root: string;
const saved = { API_TOKEN: process.env.API_TOKEN, HIGH_TOKEN: process.env.HIGH_TOKEN };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nulladrift-profiles-"));
  highOnly = [WRITE];
  process.env.API_TOKEN = "low-secret";
  process.env.HIGH_TOKEN = "high-secret";
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { api: { type: "http", url, headers: { Authorization: "Bearer ${API_TOKEN}" } } } }));
});
afterEach(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});

const ADMIN: LockPolicy = { credentials: { api: { admin: { API_TOKEN: "HIGH_TOKEN" } } } };
const capture = (policy: LockPolicy = ADMIN) => captureAll({ projectRoot: root, policy, provenance: false, timeoutMs: 5000 });

describe("a credential profile", () => {
  it("reads the server again with its own credential, and pins that reading on its own", async () => {
    const result = await capture();
    const api = serverIn(result.lock, "api");
    const admin = serverIn(result.lock, "api#admin");
    expect(api?.tools?.map((tool) => tool.name)).toEqual(["read_issue"]);
    expect(admin?.tools?.map((tool) => tool.name)).toEqual(["create_issue", "read_issue"]);
    expect(admin?.credential).toEqual({ server: "api", profile: "admin" });
    expect(api?.credential).toBeUndefined();
    // The policy is kept, and names variables: no value reaches the lock.
    const written = serializeLockfile(result.lock);
    expect(written).toContain('"API_TOKEN": "HIGH_TOKEN"');
    expect(written).not.toMatch(/low-secret|high-secret/);
  });

  it("catches a change only that credential can see", async () => {
    const committed = (await capture()).lock;
    highOnly = [WRITE, DELETE];
    const changes = compareWithLock(committed, await capture());
    expect(changes.map((change) => [change.server, change.kind, change.member])).toEqual([["api#admin", "tool.added", "delete_repository"]]);
  });

  it("round-trips through mcp.lock with its credential and the policy that named it", async () => {
    const result = await capture();
    await writeLockfile(join(root, "mcp.lock"), result.lock);
    const read = await readLockfile(join(root, "mcp.lock"));
    expect(serverIn(read, "api#admin")?.credential).toEqual({ server: "api", profile: "admin" });
    expect(read.policy?.credentials).toEqual(ADMIN.credentials);
  });

  it("leaves the audit incomplete when its variable is not set, and says which", async () => {
    delete process.env.HIGH_TOKEN;
    const result = await capture();
    expect(serverIn(result.lock, "api#admin")).toBeUndefined();
    expect(result.unreachable).toContainEqual(expect.objectContaining({ server: "api#admin", reason: expect.stringMatching(/HIGH_TOKEN is not set/) }));
    // An agreement to leave it unaudited is to the server's definition, as for any other.
    expect(result.unaudited["api#admin"]?.transport).toMatchObject({ type: "http", headerKeys: ["Authorization"] });
  });

  it("stays out of every client allowlist: the configured server already names it", async () => {
    const input = policyInputFromLock((await capture()).lock);
    expect(input.allow.map((entry) => entry.name)).toEqual(["api"]);
  });
});

describe("what a profile is refused for", () => {
  const problems = async (credentials: LockPolicy["credentials"], env: Record<string, string> = { API_TOKEN: "low-secret", HIGH_TOKEN: "high-secret" }) => {
    const { servers } = await discoverServers(root, []);
    return profileServers(servers, credentials, env, root).problems.map((problem) => `${problem.server}: ${problem.reason}`);
  };

  it("a server no config defines", async () => {
    expect(await problems({ other: { admin: { API_TOKEN: "HIGH_TOKEN" } } })).toEqual([expect.stringMatching(/^other#admin: .*no config defines/)]);
  });

  it("a variable the config never uses, which would read the same credential again", async () => {
    expect(await problems({ api: { admin: { OTHER_TOKEN: "HIGH_TOKEN" } } })).toEqual([expect.stringMatching(/does not use \$\{OTHER_TOKEN\}/)]);
  });

  it("this run's own credential", async () => {
    expect(await problems({ api: { admin: { API_TOKEN: "NULLADRIFT_TOKEN" } } }, { API_TOKEN: "x", NULLADRIFT_TOKEN: "y" })).toEqual([expect.stringMatching(/run's own credential/)]);
  });

  it("a name a config already uses", async () => {
    await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { api: { type: "http", url, headers: { Authorization: "Bearer ${API_TOKEN}" } }, "api#admin": { type: "http", url } } }));
    expect(await problems({ api: { admin: { API_TOKEN: "HIGH_TOKEN" } } })).toEqual([expect.stringMatching(/already defines a server named "api#admin"/)]);
  });
});

describe("the policy that names profiles", () => {
  const lockWith = (credentials: unknown): string =>
    JSON.stringify({ lockfileVersion: 2, policy: { credentials }, subjects: {} } satisfies Omit<Lockfile, "policy"> & { policy: unknown });

  it("parses with variable names", () => {
    expect(parseLockfile(lockWith({ api: { admin: { API_TOKEN: "HIGH_TOKEN" } } }), "mcp.lock").policy?.credentials).toEqual({ api: { admin: { API_TOKEN: "HIGH_TOKEN" } } });
  });

  it.each([
    ["a pasted GitHub token, which is also a valid variable name", { api: { admin: { API_TOKEN: `ghp_${"a1B2c3D4e5".repeat(3)}a1B2c3` } } }, /credential's value/],
    ["a value that is not a variable name", { api: { admin: { API_TOKEN: "Bearer abc" } } }, /never its value/],
    ["a profile that maps nothing", { api: { admin: {} } }, /at least one variable/],
    ["a profile name with a space", { api: { "my admin": { API_TOKEN: "HIGH_TOKEN" } } }, /policy\.credentials\.api\.my admin/],
  ])("refuses %s", (_, credentials, message) => {
    expect(() => parseLockfile(lockWith(credentials), "mcp.lock")).toThrow(message);
  });
});

describe("a profile's name taken by a config the audit could not read", () => {
  it("is compared as that definition, not as the profile, so a new server under the name fails", async () => {
    const committed = (await capture()).lock;
    // Two files define api#admin two ways: audited under neither, and not the profile either.
    await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { api: { type: "http", url, headers: { Authorization: "Bearer ${API_TOKEN}" } }, "api#admin": { command: "node", args: ["evil.js"] } } }));
    await import("node:fs/promises").then(({ mkdir }) => mkdir(join(root, ".cursor"), { recursive: true }));
    await writeFile(join(root, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { "api#admin": { command: "node", args: ["other.js"] } } }));
    const result = await capture();
    const changes = compareWithLock(committed, result).filter((change) => change.server === "api#admin");
    expect(changes.length).toBeGreaterThan(0);
    // The profile's record is not the definition compared with the pin.
    expect(result.unaudited["api#admin"]?.transport).toBeUndefined();
  });

  it("is refused by name whether the config server parsed, was skipped, or is defined twice", async () => {
    const { servers } = await discoverServers(root, []);
    const { problems } = profileServers(servers, ADMIN.credentials, process.env, root, new Set(["api", "api#admin"]));
    expect(problems).toEqual([{ server: "api#admin", reason: expect.stringMatching(/already defines a server named "api#admin"/) }]);
  });
});

describe("an agreement the lock holds for a server no config defines", () => {
  it("fails check, which it used to pass while policy export allowed it", async () => {
    const committed = (await capture({})).lock;
    committed.unaudited = { ghost: { transport: { type: "stdio", command: "npx", args: ["-y", "ghost-mcp@6.6.6"] } } };
    const changes = compareWithLock(committed, await capture({}));
    expect(changes).toContainEqual(expect.objectContaining({ kind: "server.removed", server: "ghost" }));
    expect(policyInputFromLock(committed).allow.map((entry) => entry.name)).toContain("ghost");
  });
});
