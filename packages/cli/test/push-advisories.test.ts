/**
 * Known advisories in `push`: looked up only when the control plane says the organization does,
 * and sent beside the reading, per server, for the control plane to show where the server is
 * approved.
 *
 * `push` reads no lock, so the lock's `policy.advisories.lookup` cannot reach it. The organization's
 * policy decides, through `GET /api/v1/ingest/settings`, and a control plane that predates it is
 * asked nothing and sent nothing. The flag and the variable still turn it off for one run. No test
 * reaches osv.dev or a registry (`osv-fake.ts`); the servers are the fixture server, started
 * through stand-in launchers.
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runPush } from "../src/commands/push";
import type { CommonOptions } from "../src/commands/options";
import { EXIT_CLEAN } from "../src/lib/exit";
import { FILESYSTEM, FILESYSTEM_RECORDS, fakeOsv, PYPI_RECORDS, registries } from "./osv-fake";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));

interface Received {
  method: string;
  url: string;
  authorization: string | undefined;
  body: string;
}

let server: Server;
let origin = "";
const received: Received[] = [];
/** What the control plane answers `GET /api/v1/ingest/settings` with: a body, or a status alone. */
let settings: { status: number; body?: unknown } = { status: 200, body: { advisories: { lookup: true } } };
const dirs: string[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      received.push({ method: request.method ?? "", url: request.url ?? "", authorization: request.headers.authorization, body });
      if (request.method === "GET" && request.url === "/api/v1/ingest/settings") {
        response.writeHead(settings.status, { "content-type": "application/json" }).end(settings.body === undefined ? "" : JSON.stringify(settings.body));
        return;
      }
      response
        .writeHead(201, { "content-type": "application/json" })
        .end(JSON.stringify({ readingId: "0123456789abcdef", verdict: "clean", exitCode: 0, changes: [], decision: { blocked: false, reasons: [] }, url: `${origin}/r/1` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

afterEach(async () => {
  vi.unstubAllGlobals();
  received.length = 0;
  settings = { status: 200, body: { advisories: { lookup: true } } };
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

/** A project with an npm server, a PyPI server and a local file, each started as the fixture server. */
async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "nulladrift-push-advisories-"));
  dirs.push(root);
  await mkdir(join(root, "bin"));
  // Stand-ins for the launchers: each ignores what it is asked to run and starts the fixture server.
  const launcher = async (name: string) => {
    const path = join(root, "bin", name);
    await writeFile(path, `#!/usr/bin/env node\nawait import(${JSON.stringify(pathToFileURL(SERVER).href)});\n`, "utf8");
    await chmod(path, 0o755);
    return path;
  };
  await writeFile(
    join(root, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        filesystem: { command: await launcher("npx"), args: ["-y", `${FILESYSTEM}@0.6.2`, "."] },
        python: { command: await launcher("uvx"), args: ["example-mcp-server==1.4.1"] },
        local: { command: process.execPath, args: [SERVER] },
      },
    }),
    "utf8",
  );
  return root;
}

/** Push the project outside any CI, and return what it printed, what it sent, and what osv.dev was asked. */
async function pushed(overrides: Partial<CommonOptions> = {}, env: Record<string, string> = {}) {
  received.length = 0;
  const root = await project();
  registries();
  const osv = fakeOsv([...FILESYSTEM_RECORDS, ...PYPI_RECORDS]);
  const saved = Object.fromEntries(["HOME", "GITHUB_ACTIONS", "NULLADRIFT_ID_TOKEN", "NULLADRIFT_ADVISORIES"].map((name) => [name, process.env[name]]));
  process.env["HOME"] = join(root, "home");
  delete process.env["GITHUB_ACTIONS"];
  delete process.env["NULLADRIFT_ID_TOKEN"];
  delete process.env["NULLADRIFT_ADVISORIES"];
  Object.assign(process.env, env);
  const errors: string[] = [];
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (errors.push(String(chunk)), true));
  try {
    const code = await runPush({
      projectRoot: root,
      lockPath: join(root, "mcp.lock"),
      configFiles: [],
      timeoutMs: 20_000,
      allowUnreachable: false,
      format: "human",
      apiUrl: origin,
      token: "ndft_test",
      project: "web",
      provenance: true,
      advisoryFetch: osv.fetch,
      ...overrides,
    });
    const reading = received.find((request) => request.method === "POST" && request.url === "/api/v1/ingest");
    return {
      code,
      // eslint-disable-next-line no-control-regex -- colour codes start with ESC, which is what is being removed
      stderr: errors.join("").replace(/\x1b\[[0-9;]*m/g, ""),
      body: JSON.parse(reading?.body ?? "{}") as Record<string, unknown>,
      asked: received.filter((request) => request.url === "/api/v1/ingest/settings"),
      osv,
    };
  } finally {
    out.mockRestore();
    err.mockRestore();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("push and known advisories", () => {
  it("looks them up when the organization does, and sends the release looked up for each server with what was found", async () => {
    const { code, stderr, body, asked, osv } = await pushed();
    expect(code).toBe(EXIT_CLEAN);
    expect(asked).toEqual([expect.objectContaining({ method: "GET", authorization: "Bearer ndft_test" })]);
    expect(osv.queries).toEqual(
      expect.arrayContaining([
        { package: { ecosystem: "npm", name: FILESYSTEM }, version: "0.6.2" },
        { package: { ecosystem: "PyPI", name: "example-mcp-server" }, version: "1.4.1" },
      ]),
    );
    const advisories = body["advisories"] as Record<string, unknown>;
    expect(advisories).toMatchObject({
      status: "checked",
      source: "osv.dev",
      releases: [
        { server: "filesystem", ecosystem: "npm", name: FILESYSTEM, version: "0.6.2" },
        { server: "python", ecosystem: "pypi", name: "example-mcp-server", version: "1.4.1" },
      ],
      notLookedUp: [{ server: "local", reason: "local file" }],
    });
    const found = advisories["found"] as Array<Record<string, unknown>>;
    expect(found.map((advisory) => [advisory["server"], advisory["id"], advisory["severity"]])).toEqual([
      ["filesystem", "GHSA-hc55-p739-j48w", "high"],
      ["filesystem", "GHSA-q66q-fx2p-7w4m", "high"],
      ["python", "GHSA-0000-1111-2222", "critical"],
    ]);
    expect(found[2]).toMatchObject({ aliases: expect.arrayContaining(["CVE-2099-0001", "PYSEC-2099-1"]), fixed: "1.4.2", summary: "example-mcp-server reads files outside its root" });
    // No link and no verdict travel with them: the control plane builds the link from the id, and decides.
    for (const advisory of found) {
      expect(Object.keys(advisory).sort()).toEqual(expect.arrayContaining(["aliases", "id", "server", "severity"]));
      expect(advisory).not.toHaveProperty("url");
      expect(advisory).not.toHaveProperty("fails");
    }
    expect(stderr).toContain(`filesystem runs ${FILESYSTEM}@0.6.2, which has 2 known advisories:`);
    expect(stderr).toContain("python runs example-mcp-server==1.4.1, which has 1 known advisory:");
    expect(stderr).toContain("high GHSA-hc55-p739-j48w:");
    expect(stderr).toContain("Advisory records from OSV.dev");
  }, 60_000);

  it("looks nothing up when the organization has turned it off, and says so in the reading", async () => {
    settings = { status: 200, body: { advisories: { lookup: false } } };
    const { code, stderr, body, osv } = await pushed();
    expect(code).toBe(EXIT_CLEAN);
    expect(osv.queries).toEqual([]);
    expect(body["advisories"]).toEqual({ status: "off", reason: "turned off by the organization's policy on the control plane", source: "osv.dev", releases: [], found: [], notLookedUp: [] });
    expect(stderr).not.toMatch(/advisor/i);
  }, 60_000);

  it("asks osv.dev nothing, and sends nothing, for a control plane from before advisories", async () => {
    settings = { status: 404 };
    const { code, body, osv } = await pushed();
    expect(code).toBe(EXIT_CLEAN);
    expect(osv.queries).toEqual([]);
    expect(body).not.toHaveProperty("advisories");
    expect(body["servers"]).toHaveLength(3);
  }, 60_000);

  it("does not take a control plane that cannot say for a yes", async () => {
    settings = { status: 500, body: { error: "boom" } };
    const garbled = await pushed();
    expect(garbled.osv.queries).toEqual([]);
    expect(garbled.body["advisories"]).toMatchObject({ status: "not-checked", reason: "the control plane did not say whether this organization looks them up: it answered 500" });
    expect(garbled.stderr).toContain("advisories not checked: the control plane did not say whether this organization looks them up: it answered 500");
    expect(garbled.code).toBe(EXIT_CLEAN);

    settings = { status: 200, body: { advisories: { lookup: "yes" } } };
    const unreadable = await pushed();
    expect(unreadable.osv.queries).toEqual([]);
    expect(unreadable.body["advisories"]).toMatchObject({ status: "not-checked", reason: expect.stringMatching(/its answer did not hold a setting for them$/) });
  }, 60_000);

  it.each([
    ["--no-advisories", { advisories: false }, {}, "turned off by --no-advisories"],
    ["NULLADRIFT_ADVISORIES=off", {}, { NULLADRIFT_ADVISORIES: "off" }, "turned off by NULLADRIFT_ADVISORIES"],
  ] as const)("turns it off for one run with %s, without asking the control plane", async (_, overrides, env, reason) => {
    const { code, body, asked, osv } = await pushed(overrides, env);
    expect(code).toBe(EXIT_CLEAN);
    expect(asked).toEqual([]);
    expect(osv.queries).toEqual([]);
    expect(body["advisories"]).toMatchObject({ status: "off", reason, found: [] });
  }, 60_000);

  it("sends a lookup that did not finish as not checked, and exits as the control plane says", async () => {
    const root = await project();
    registries();
    const errors: string[] = [];
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (errors.push(String(chunk)), true));
    const home = process.env["HOME"];
    process.env["HOME"] = join(root, "home");
    try {
      const code = await runPush({
        projectRoot: root,
        lockPath: join(root, "mcp.lock"),
        configFiles: [],
        timeoutMs: 20_000,
        allowUnreachable: false,
        format: "human",
        apiUrl: origin,
        token: "ndft_test",
        project: "web",
        provenance: true,
        advisoryFetch: fakeOsv([], "unreachable").fetch,
      });
      expect(code).toBe(EXIT_CLEAN);
    } finally {
      out.mockRestore();
      err.mockRestore();
      if (home === undefined) delete process.env["HOME"];
      else process.env["HOME"] = home;
    }
    const body = JSON.parse(received.find((request) => request.method === "POST")?.body ?? "{}") as Record<string, unknown>;
    expect(body["advisories"]).toEqual({ status: "not-checked", reason: "could not reach api.osv.dev (ENOTFOUND)", source: "osv.dev", releases: [], found: [], notLookedUp: expect.any(Array) });
    expect(errors.join("")).toContain("could not reach api.osv.dev (ENOTFOUND)");
  }, 60_000);
});
