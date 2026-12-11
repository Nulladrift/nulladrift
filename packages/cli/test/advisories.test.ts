/**
 * Known advisories for the release each server runs, looked up on osv.dev by `check` and `review`.
 *
 * No test here reaches osv.dev (see no-osv.setup.ts): the lookup is handed a fake that answers as
 * the API does, matching each query's exact version against the records' ranges, and keeps every
 * query it was sent. The npm records are OSV's own (core's test fixtures); the PyPI ones are built
 * to the same schema for a package that does not exist. The servers are the repository's fixture
 * server, started through a stand-in launcher; the public registries are a stubbed fetch.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compareVersions, type PinnedRelease } from "@nulladrift/core";
import { adviseOn, releasesToLookUp } from "../src/advisories";
import { runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import { runReview } from "../src/commands/review";
import type { CommonOptions } from "../src/commands/options";
import { EXIT_CLEAN, EXIT_DRIFT } from "../src/lib/exit";
import { readLockfile, writeLockfile } from "../src/lock/io";
import type { LockPolicy } from "../src/lock/types";
import { renderCodeQualityReport } from "../src/report/code-quality";
import { renderJunitReport } from "../src/report/junit";
import { renderMarkdownReport } from "../src/report/markdown";
import { readCheckReport } from "../src/report/read";
import type { AuditReport } from "../src/report/types";
import { configured, http, lockWith, stdio, surface } from "./helpers";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const TIMEOUT_MS = 20_000;
const osvRecord = async (id: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(new URL(`../../core/test/fixtures/osv/${id}.json`, import.meta.url), "utf8")) as Record<string, unknown>;

const FILESYSTEM = "@modelcontextprotocol/server-filesystem";
const FILESYSTEM_RECORDS = [await osvRecord("GHSA-hc55-p739-j48w"), await osvRecord("GHSA-q66q-fx2p-7w4m")];

/** Two records of one flaw in a PyPI package, from GitHub's database and the Python one, each naming the other. */
const PYPI_RECORDS = [
  {
    id: "GHSA-0000-1111-2222",
    summary: "example-mcp-server reads files outside its root",
    aliases: ["CVE-2099-0001", "PYSEC-2099-1"],
    modified: "2026-12-01T00:00:00Z",
    database_specific: { severity: "CRITICAL" },
    affected: [{ package: { ecosystem: "PyPI", name: "example-mcp-server" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "1.4.2" }] }] }],
  },
  {
    id: "PYSEC-2099-1",
    details: "example-mcp-server before 1.4.2 reads files outside its root.\nMore detail.",
    aliases: ["CVE-2099-0001", "GHSA-0000-1111-2222"],
    modified: "2026-12-01T00:00:00Z",
    affected: [{ package: { ecosystem: "PyPI", name: "example-mcp-server" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "1.4.2" }] }] }],
  },
];

interface FakeOsv {
  fetch: typeof fetch;
  /** Every query sent to `/v1/querybatch`, in order. */
  queries: Array<{ package: { ecosystem: string; name: string }; version: string }>;
  /** Every record fetched by id. */
  fetched: string[];
}

/** Whether a record's ranges for the queried package hold its version: OSV's matching, for the events these records use. */
function affects(record: Record<string, unknown>, query: FakeOsv["queries"][number]): boolean {
  const ecosystem: PinnedRelease["ecosystem"] = query.package.ecosystem === "npm" ? "npm" : "pypi";
  const affected = (record["affected"] as Array<{ package: { ecosystem: string; name: string }; ranges: Array<{ events: Array<Record<string, string>> }> }>) ?? [];
  return affected.some(
    (entry) =>
      entry.package.ecosystem === query.package.ecosystem &&
      entry.package.name === query.package.name &&
      entry.ranges.some((range) => {
        let inside = false;
        for (const event of range.events) {
          if (event["introduced"] !== undefined && (event["introduced"] === "0" || compareVersions(ecosystem, query.version, event["introduced"])! >= 0)) inside = true;
          if (event["fixed"] !== undefined && compareVersions(ecosystem, query.version, event["fixed"])! >= 0) inside = false;
          if (event["last_affected"] !== undefined && compareVersions(ecosystem, query.version, event["last_affected"])! > 0) inside = false;
        }
        return inside;
      }),
  );
}

function fakeOsv(records: Array<Record<string, unknown>>, fail?: "unreachable" | 503 | "hang"): FakeOsv {
  const queries: FakeOsv["queries"] = [];
  const fetched: string[] = [];
  const fake = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input);
    if (fail === "unreachable") throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    if (fail === 503) return new Response("unavailable", { status: 503 });
    if (fail === "hang") {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error)));
    }
    if (url === "https://api.osv.dev/v1/querybatch" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { queries: FakeOsv["queries"] };
      queries.push(...body.queries);
      return Response.json({
        results: body.queries.map((query) => {
          const vulns = records.filter((record) => affects(record, query)).map((record) => ({ id: record["id"], modified: record["modified"] }));
          return vulns.length > 0 ? { vulns } : {};
        }),
      });
    }
    const id = /^https:\/\/api\.osv\.dev\/v1\/vulns\/(.+)$/.exec(url)?.[1];
    if (id !== undefined) {
      fetched.push(decodeURIComponent(id));
      const record = records.find((entry) => entry["id"] === decodeURIComponent(id));
      return record ? Response.json(record) : new Response("not found", { status: 404 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return { fetch: fake, queries, fetched };
}

// ------------------------------------------------------------------------------- which releases

describe("which releases are looked up", () => {
  const npm = (name: string, version: string) => ({ ecosystem: "npm" as const, name, version, integrity: "sha512-x" });
  const capture = (pinsReadFrom: Record<string, string>) => {
    const lock = lockWith({
      filesystem: { config: configured("filesystem", stdio("npx", ["-y", `${FILESYSTEM}@0.6.2`])), surface: surface() },
      internal: { config: configured("internal", stdio("npx", ["-y", "@acme/mcp-server@1.0.0"])), surface: surface() },
      unscoped: { config: configured("unscoped", stdio("npx", ["-y", "left-pad-mcp@1.0.0"])), surface: surface() },
      python: { config: configured("python", stdio("uvx", ["example-mcp-server==1.4.1"])), surface: surface() },
      carried: { config: configured("carried", stdio("npx", ["-y", "carried-mcp@2.0.0"])), surface: surface() },
      image: { config: configured("image", stdio("docker", ["run", "-i", "mcp/everything@sha256:" + "a".repeat(64)])), surface: surface() },
      local: { config: configured("local", stdio("node", ["./server.mjs"])), surface: surface() },
      onpath: { config: configured("onpath", stdio("my-mcp-server", [])), surface: surface() },
      docs: { config: configured("docs", http("https://mcp.example.com/mcp")), surface: surface() },
    });
    const pin = (name: string, provenance: object) => Object.assign(lock.subjects[name]!, { provenance });
    pin("filesystem", npm(FILESYSTEM, "0.6.2"));
    pin("internal", npm("@acme/mcp-server", "1.0.0"));
    pin("unscoped", npm("left-pad-mcp", "1.0.0"));
    pin("python", { ecosystem: "pypi", name: "example-mcp-server", version: "1.4.1" });
    pin("carried", npm("carried-mcp", "2.0.0"));
    pin("image", { ecosystem: "oci", name: "mcp/everything", integrity: `sha256:${"a".repeat(64)}` });
    pin("local", { ecosystem: "file", name: "server.mjs", integrity: "sha256:x" });
    // A credential profile runs what its server runs, and is not asked about twice.
    lock.subjects["filesystem#ci"] = { ...lock.subjects["filesystem"]!, credential: { server: "filesystem", profile: "ci" } } as (typeof lock.subjects)[string];
    return { lock, unaudited: {}, unauditedProvenance: {}, pinsReadFrom };
  };

  it("looks up what the public registry answered for on this run, and says why it left out the rest", () => {
    const { releases, notLookedUp } = releasesToLookUp(
      capture({ filesystem: "https://registry.npmjs.org", internal: "https://registry.npmjs.org", unscoped: "https://registry.npmjs.org", python: "https://pypi.org/pypi" }),
    );
    expect(releases.map((release) => `${release.server} ${release.name} ${release.version}`)).toEqual([
      `filesystem ${FILESYSTEM} 0.6.2`,
      "internal @acme/mcp-server 1.0.0",
      "python example-mcp-server 1.4.1",
      "unscoped left-pad-mcp 1.0.0",
    ]);
    expect(notLookedUp).toEqual([
      { server: "carried", reason: "not read from its registry on this run" },
      { server: "docs", reason: "remote server" },
      { server: "image", reason: "container image" },
      { server: "local", reason: "local file" },
      { server: "onpath", reason: "no npm or PyPI package" },
    ]);
  });

  it("never sends a scoped name, or any Python name, read from a registry other than the public one", () => {
    const mirror = "https://artifactory.acme.internal/api/npm/npm-virtual";
    const { releases, notLookedUp } = releasesToLookUp(
      capture({ filesystem: mirror, internal: mirror, unscoped: mirror, python: "https://devpi.acme.internal/root/pypi" }),
    );
    // An unscoped name is npm's public namespace, whatever mirror served it.
    expect(releases.map((release) => release.server)).toEqual(["unscoped"]);
    expect(notLookedUp).toEqual(
      expect.arrayContaining([
        { server: "filesystem", reason: "scoped package from a registry other than registry.npmjs.org" },
        { server: "internal", reason: "scoped package from a registry other than registry.npmjs.org" },
        { server: "python", reason: "from a package index other than pypi.org" },
      ]),
    );
  });

  it("treats the Yarn registry and a trailing slash as the public one", () => {
    expect(releasesToLookUp(capture({ filesystem: "https://registry.yarnpkg.com/" })).releases.map((release) => release.server)).toEqual(["filesystem"]);
  });

  it("looks up a server that could not be audited by what it was read to run", () => {
    const { releases } = releasesToLookUp({
      lock: lockWith({}),
      unaudited: { down: { transport: { type: "stdio", command: "npx", args: ["-y", `${FILESYSTEM}@0.6.2`] } } },
      unauditedProvenance: { down: { ecosystem: "npm", name: FILESYSTEM, version: "0.6.2" } },
      pinsReadFrom: { down: "https://registry.npmjs.org" },
    });
    expect(releases).toEqual([{ server: "down", ecosystem: "npm", name: FILESYSTEM, version: "0.6.2" }]);
  });
});

// ------------------------------------------------------------------------------- the lookup

describe("the lookup", () => {
  const pinned = (version: string, pypi?: string) => {
    const lock = lockWith({
      filesystem: { config: configured("filesystem", stdio("npx", ["-y", `${FILESYSTEM}@${version}`])), surface: surface() },
      ...(pypi ? { python: { config: configured("python", stdio("uvx", [`example-mcp-server==${pypi}`])), surface: surface() } } : {}),
    });
    Object.assign(lock.subjects["filesystem"]!, { provenance: { ecosystem: "npm", name: FILESYSTEM, version } });
    if (pypi) Object.assign(lock.subjects["python"]!, { provenance: { ecosystem: "pypi", name: "example-mcp-server", version: pypi } });
    return { lock, unaudited: {}, unauditedProvenance: {}, pinsReadFrom: { filesystem: "https://registry.npmjs.org", python: "https://pypi.org/pypi" } };
  };

  it("finds the advisories for the pinned version, with its rating, summary, fix and link", async () => {
    const osv = fakeOsv([await osvRecord("GHSA-hc55-p739-j48w"), await osvRecord("GHSA-q66q-fx2p-7w4m")]);
    const check = await adviseOn(pinned("0.6.2"), { fetch: osv.fetch });
    // Asked by exact version, so OSV matches by npm's rules and answers only for that release.
    expect(osv.queries).toEqual([{ package: { ecosystem: "npm", name: FILESYSTEM }, version: "0.6.2" }]);
    expect(check).toMatchObject({ status: "checked", source: "osv.dev", lookedUp: 1, notLookedUp: [] });
    expect(check.found).toEqual([
      {
        server: "filesystem",
        ecosystem: "npm",
        name: FILESYSTEM,
        version: "0.6.2",
        id: "GHSA-hc55-p739-j48w",
        aliases: ["CVE-2025-53110"],
        severity: "high",
        summary: "@modelcontextprotocol/server-filesystem vulnerability allows for path validation bypass via colliding path prefix",
        fixed: "2025.7.1",
        url: "https://osv.dev/vulnerability/GHSA-hc55-p739-j48w",
      },
      expect.objectContaining({ id: "GHSA-q66q-fx2p-7w4m", severity: "high", fixed: "2025.7.1" }),
    ]);
  });

  it("finds nothing for a version outside the affected range, and fetches no record", async () => {
    const osv = fakeOsv([await osvRecord("GHSA-hc55-p739-j48w")]);
    const check = await adviseOn(pinned("2025.7.1"), { fetch: osv.fetch });
    expect(osv.queries).toEqual([{ package: { ecosystem: "npm", name: FILESYSTEM }, version: "2025.7.1" }]);
    expect(osv.fetched).toEqual([]);
    expect(check).toMatchObject({ status: "checked", lookedUp: 1, found: [] });
  });

  it("merges one flaw's two records for a PyPI release, and maps the rating", async () => {
    const osv = fakeOsv(PYPI_RECORDS);
    const check = await adviseOn(pinned("2025.7.1", "1.4.1"), { fetch: osv.fetch });
    expect(osv.queries).toContainEqual({ package: { ecosystem: "PyPI", name: "example-mcp-server" }, version: "1.4.1" });
    expect(check.found).toEqual([
      expect.objectContaining({ server: "python", id: "GHSA-0000-1111-2222", aliases: ["CVE-2099-0001", "PYSEC-2099-1"], severity: "critical", fixed: "1.4.2" }),
    ]);
  });

  it("fails on a rating at or above failOn, and not on one an ignore names, until it expires", async () => {
    const records = [await osvRecord("GHSA-hc55-p739-j48w"), await osvRecord("GHSA-q66q-fx2p-7w4m")];
    const judged = async (policy: LockPolicy["advisories"]) => (await adviseOn(pinned("0.6.2"), { fetch: fakeOsv(records).fetch, policy })).found;
    expect((await judged({ failOn: "high" })).map((advisory) => advisory.fails)).toEqual([true, true]);
    expect((await judged({ failOn: "critical" })).map((advisory) => advisory.fails)).toEqual([undefined, undefined]);
    const ignoring = await judged({ failOn: "high", ignore: [{ id: "CVE-2025-53110", reason: "The server is given one root, and no path from the model." }] });
    expect(ignoring[0]).toMatchObject({ id: "GHSA-hc55-p739-j48w", ignored: { reason: "The server is given one root, and no path from the model." } });
    expect(ignoring[0]?.fails).toBeUndefined();
    expect(ignoring[1]?.fails).toBe(true);
    const lapsed = await judged({ failOn: "high", ignore: [{ id: "GHSA-hc55-p739-j48w", reason: "Until the upgrade.", expires: "2000-01-01" }] });
    expect(lapsed[0]).toMatchObject({ ignoreExpired: "2000-01-01", fails: true });
  });

  it("says why it did not finish, and finds nothing rather than part of the answer", async () => {
    const records = [await osvRecord("GHSA-hc55-p739-j48w")];
    expect(await adviseOn(pinned("0.6.2"), { fetch: fakeOsv(records, "unreachable").fetch, policy: { failOn: "critical" } })).toMatchObject({
      status: "not-checked",
      reason: "could not reach api.osv.dev (ENOTFOUND)",
      failOn: "critical",
      found: [],
    });
    expect(await adviseOn(pinned("0.6.2"), { fetch: fakeOsv(records, 503).fetch })).toMatchObject({ status: "not-checked", reason: "api.osv.dev answered 503" });
    expect(await adviseOn(pinned("0.6.2"), { fetch: fakeOsv(records, "hang").fetch, timeoutMs: 50 })).toMatchObject({
      status: "not-checked",
      reason: "api.osv.dev did not answer within 0s",
    });
    // A record that never arrives is a lookup that did not finish, not an advisory to leave out.
    const missing = fakeOsv(records);
    const withoutRecord: typeof fetch = async (input, init) => (String(input).includes("/v1/vulns/") ? new Response("", { status: 500 }) : missing.fetch(input, init));
    expect(await adviseOn(pinned("0.6.2"), { fetch: withoutRecord })).toMatchObject({ status: "not-checked", reason: "api.osv.dev answered 500" });
    // An answer under another record's id is not taken for this one.
    const swapped: typeof fetch = async (input, init) =>
      String(input).includes("/v1/vulns/") ? Response.json({ ...records[0], id: "GHSA-q66q-fx2p-7w4m" }) : missing.fetch(input, init);
    expect(await adviseOn(pinned("0.6.2"), { fetch: swapped })).toMatchObject({ status: "not-checked" });
  });

  it("is turned off by the flag, the variable or the policy, and then asks nothing", async () => {
    const osv = fakeOsv([await osvRecord("GHSA-hc55-p739-j48w")]);
    expect(await adviseOn(pinned("0.6.2"), { fetch: osv.fetch, off: true })).toMatchObject({ status: "off", reason: "turned off by --no-advisories" });
    expect(await adviseOn(pinned("0.6.2"), { fetch: osv.fetch, env: { NULLADRIFT_ADVISORIES: "off" } })).toMatchObject({ status: "off", reason: "turned off by NULLADRIFT_ADVISORIES" });
    expect(await adviseOn(pinned("0.6.2"), { fetch: osv.fetch, env: { NULLADRIFT_ADVISORIES: "0" } })).toMatchObject({ status: "off" });
    expect(await adviseOn(pinned("0.6.2"), { fetch: osv.fetch, policy: { lookup: false, failOn: "high" } })).toMatchObject({
      status: "off",
      reason: "turned off by policy.advisories.lookup in mcp.lock",
    });
    expect(osv.queries).toEqual([]);
    // Any other value leaves it on.
    expect(await adviseOn(pinned("0.6.2"), { fetch: osv.fetch, env: { NULLADRIFT_ADVISORIES: "on" } })).toMatchObject({ status: "checked" });
  });

  it("asks nothing when there is nothing to look up", async () => {
    const osv = fakeOsv([]);
    const check = await adviseOn({ lock: lockWith({ docs: { config: configured("docs", http()), surface: surface() } }), unaudited: {}, unauditedProvenance: {}, pinsReadFrom: {} }, { fetch: osv.fetch });
    expect(check).toMatchObject({ status: "checked", lookedUp: 0, notLookedUp: [{ server: "docs", reason: "remote server" }] });
    expect(osv.queries).toEqual([]);
  });
});

// ------------------------------------------------------------------------------- check and review

describe("check and review", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  /** The public registries, answering for the releases these projects pin. */
  function registries(): void {
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `https://registry.npmjs.org/@modelcontextprotocol%2Fserver-filesystem/0.6.2`) return Response.json({ version: "0.6.2", dist: { integrity: "sha512-filesystem-0.6.2" } });
      if (url === "https://pypi.org/pypi/example-mcp-server/1.4.1/json") return Response.json({ info: { version: "1.4.1" }, urls: [] });
      // Anything else at the two registries is not found; by host, so no other address is taken for one.
      const host = new URL(url).hostname;
      if (host === "registry.npmjs.org" || host === "pypi.org") return new Response(null, { status: 404 });
      return real(input, init);
    }) as typeof fetch);
  }

  async function project(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "nulladrift-advisories-"));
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
          // By digest, which needs no registry: a tag would be resolved against Docker Hub itself.
          everything: { command: await launcher("docker"), args: ["run", "-i", "--rm", `mcp/everything@sha256:${"b".repeat(64)}`] },
          local: { command: process.execPath, args: [SERVER] },
        },
      }),
      "utf8",
    );
    return root;
  }

  function options(root: string, overrides: Partial<CommonOptions> = {}): CommonOptions {
    return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: TIMEOUT_MS, startServers: true, allowUnreachable: false, format: "human", provenance: true, ...overrides };
  }

  async function run<T>(root: string, body: () => Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
    const saved = process.env["HOME"];
    process.env["HOME"] = join(root, "home");
    const writes = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)] as const;
    let stdout = "";
    let stderr = "";
    process.stdout.write = ((chunk: string | Uint8Array) => ((stdout += String(chunk)), true)) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => ((stderr += String(chunk)), true)) as typeof process.stderr.write;
    try {
      return { result: await body(), stdout, stderr };
    } finally {
      process.stdout.write = writes[0];
      process.stderr.write = writes[1];
      if (saved === undefined) delete process.env["HOME"];
      else process.env["HOME"] = saved;
    }
  }

  async function pinned(policy?: LockPolicy["advisories"]): Promise<string> {
    const root = await project();
    registries();
    expect((await run(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
    if (policy !== undefined) {
      const lock = await readLockfile(join(root, "mcp.lock"));
      await writeLockfile(join(root, "mcp.lock"), { ...lock, policy: { ...lock.policy, advisories: policy } });
    }
    return root;
  }

  const records = (): Array<Record<string, unknown>> => [FILESYSTEM_RECORDS[0]!, FILESYSTEM_RECORDS[1]!, ...PYPI_RECORDS];

  it(
    "puts each advisory under its server, and does not change the exit code",
    async () => {
      const root = await pinned();
      const osv = fakeOsv(records());
      const check = await run(root, () => runCheck(options(root, { advisoryFetch: osv.fetch })));
      expect(check.result).toBe(EXIT_CLEAN);
      expect(check.stdout).toContain("3 known advisory(ies) for the release 2 server(s) run:");
      expect(check.stdout).toMatch(/filesystem\S*\s+\S*@modelcontextprotocol\/server-filesystem@0\.6\.2/);
      expect(check.stdout).toMatch(/high\s+GHSA-hc55-p739-j48w\s+@modelcontextprotocol\/server-filesystem vulnerability allows for path validation bypass via colliding path prefix; fixed in 2025\.7\.1\s+\S*https:\/\/osv\.dev\/vulnerability\/GHSA-hc55-p739-j48w/);
      expect(check.stdout).toMatch(/critical\s+GHSA-0000-1111-2222\s+example-mcp-server reads files outside its root; fixed in 1\.4\.2/);
      expect(check.stdout).toContain("Not looked up: everything (container image); local (local file).");
      expect(check.stdout).toContain("This did not change the verdict");
      expect(check.stdout).toContain("CC-BY 4.0");
      expect(check.stdout).toContain("✓ 4 server(s) match");
      // Each release once, by its exact version; the image and the file are never sent.
      expect(osv.queries).toEqual([
        { package: { ecosystem: "npm", name: FILESYSTEM }, version: "0.6.2" },
        { package: { ecosystem: "PyPI", name: "example-mcp-server" }, version: "1.4.1" },
      ]);
    },
    TIMEOUT_MS * 3,
  );

  it(
    "fails at policy.advisories.failOn, and passes on what the lock ignores with a reason",
    async () => {
      const root = await pinned({ failOn: "critical" });
      const failing = await run(root, () => runCheck(options(root, { advisoryFetch: fakeOsv(records()).fetch })));
      expect(failing.result).toBe(EXIT_DRIFT);
      expect(failing.stdout).toMatch(/GHSA-0000-1111-2222\S*\s+\S*fails/);
      expect(failing.stdout).toContain("1 known advisory(ies) fail this check under policy.advisories.failOn.");
      expect(failing.stdout).not.toContain("✓");

      const lock = await readLockfile(join(root, "mcp.lock"));
      await writeLockfile(join(root, "mcp.lock"), {
        ...lock,
        policy: { advisories: { failOn: "critical", ignore: [{ id: "CVE-2099-0001", reason: "Only ever given a read-only root.", expires: "2999-01-01" }] } },
      });
      const ignored = await run(root, () => runCheck(options(root, { advisoryFetch: fakeOsv(records()).fetch })));
      expect(ignored.result).toBe(EXIT_CLEAN);
      expect(ignored.stdout).toContain("ignored until 2999-01-01 in mcp.lock: Only ever given a read-only root.");
    },
    TIMEOUT_MS * 4,
  );

  it(
    "never fails when the lookup cannot finish, whatever failOn says, and says so",
    async () => {
      const root = await pinned({ failOn: "low" });
      const human = await run(root, () => runCheck(options(root, { advisoryFetch: fakeOsv(records(), "unreachable").fetch })));
      expect(human.result).toBe(EXIT_CLEAN);
      expect(human.stdout).toContain("advisories not checked: could not reach api.osv.dev (ENOTFOUND); policy.advisories.failOn (low) was not applied");
      const json = await run(root, () => runCheck(options(root, { format: "json", advisoryFetch: fakeOsv(records(), 503).fetch })));
      expect(json.result).toBe(EXIT_CLEAN);
      expect(json.stderr).toContain("advisories not checked: api.osv.dev answered 503");
      expect((JSON.parse(json.stdout) as { advisories: unknown }).advisories).toMatchObject({ status: "not-checked", reason: "api.osv.dev answered 503", found: [] });
    },
    TIMEOUT_MS * 4,
  );

  it(
    "writes the advisories into --json and --sarif, which comment --report reads back",
    async () => {
      const root = await pinned({ failOn: "critical" });
      const json = await run(root, () => runCheck(options(root, { format: "json", advisoryFetch: fakeOsv(records()).fetch })));
      expect(json.result).toBe(EXIT_DRIFT);
      const report = JSON.parse(json.stdout) as { exitCode: number; summary: Record<string, number>; advisories: Record<string, unknown> };
      expect(report.exitCode).toBe(EXIT_DRIFT);
      expect(report.summary).toMatchObject({ advisories: 3, advisoriesFailing: 1, drifted: 0 });
      expect(report.advisories).toMatchObject({
        status: "checked",
        source: "osv.dev",
        lookedUp: 2,
        failOn: "critical",
        notLookedUp: [
          { server: "everything", reason: "container image" },
          { server: "local", reason: "local file" },
        ],
      });
      expect(report.advisories["found"]).toContainEqual({
        server: "python",
        ecosystem: "pypi",
        name: "example-mcp-server",
        version: "1.4.1",
        id: "GHSA-0000-1111-2222",
        aliases: ["CVE-2099-0001", "PYSEC-2099-1"],
        severity: "critical",
        summary: "example-mcp-server reads files outside its root",
        fixed: "1.4.2",
        url: "https://osv.dev/vulnerability/GHSA-0000-1111-2222",
        fails: true,
      });

      // Read back for a comment from a job that starts nothing, and refused when a link was changed.
      const path = join(root, "report.json");
      await writeFile(path, json.stdout, "utf8");
      const { report: read } = await readCheckReport(path);
      expect(read.advisories?.found).toHaveLength(3);
      const body = renderMarkdownReport(read)!;
      expect(body).toContain("### 1 known advisory this project's policy does not accept");
      expect(body).toContain("[GHSA-0000-1111-2222](https://osv.dev/vulnerability/GHSA-0000-1111-2222)");
      expect(body).toContain("<details><summary>2 known advisories for the release a server runs</summary>");
      const tampered = json.stdout.replace("https://osv.dev/vulnerability/GHSA-0000-1111-2222", "https://evil.example/GHSA-0000-1111-2222");
      await writeFile(path, tampered, "utf8");
      await expect(readCheckReport(path)).rejects.toThrow(/link is its record on osv\.dev/);

      const sarif = await run(root, () => runCheck(options(root, { format: "sarif", advisoryFetch: fakeOsv(records()).fetch })));
      const document = JSON.parse(sarif.stdout) as { runs: Array<{ tool: { driver: { rules: Array<{ id: string; defaultConfiguration: { level: string } }> } }; results: Array<{ ruleId: string; level: string; message: { text: string }; properties?: unknown }> }> };
      const rule = document.runs[0]!.tool.driver.rules.find((entry) => entry.id === "server.artifact.advisory");
      expect(rule?.defaultConfiguration.level).toBe("warning");
      const results = document.runs[0]!.results.filter((result) => result.ruleId === "server.artifact.advisory");
      expect(results.map((result) => result.level).sort()).toEqual(["error", "warning", "warning"]);
      expect(results.find((result) => result.level === "error")?.message.text).toContain("python: example-mcp-server==1.4.1 has a known critical advisory, GHSA-0000-1111-2222");
      // No security-severity: GitHub would fail a pull request on a high one by default, and that gate is the policy's.
      expect(sarif.stdout).not.toContain("security-severity");
    },
    TIMEOUT_MS * 4,
  );

  it(
    "is turned off by --no-advisories, NULLADRIFT_ADVISORIES and the lock's policy",
    async () => {
      const root = await pinned();
      const osv = fakeOsv(records());
      const flag = await run(root, () => runCheck(options(root, { advisories: false, advisoryFetch: osv.fetch })));
      expect(flag.stdout).toContain("Advisories were not looked up: turned off by --no-advisories.");
      vi.stubEnv("NULLADRIFT_ADVISORIES", "off");
      const env = await run(root, () => runCheck(options(root, { format: "json", advisoryFetch: osv.fetch })));
      vi.unstubAllEnvs();
      expect((JSON.parse(env.stdout) as { advisories: unknown }).advisories).toMatchObject({ status: "off", reason: "turned off by NULLADRIFT_ADVISORIES" });
      const lock = await readLockfile(join(root, "mcp.lock"));
      await writeLockfile(join(root, "mcp.lock"), { ...lock, policy: { advisories: { lookup: false, failOn: "low" } } });
      const policy = await run(root, () => runCheck(options(root, { advisoryFetch: osv.fetch })));
      expect(policy.result).toBe(EXIT_CLEAN);
      expect(policy.stdout).toContain("turned off by policy.advisories.lookup in mcp.lock");
      expect(osv.queries).toEqual([]);
    },
    TIMEOUT_MS * 4,
  );

  it(
    "shows review the advisories for the release it would accept, under that server",
    async () => {
      const root = await pinned({ failOn: "high" });
      // A new release of the server, with the server's surface unchanged: an artifact change to review.
      const config = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8")) as { mcpServers: Record<string, { args: string[] }> };
      config.mcpServers["filesystem"]!.args = ["-y", `${FILESYSTEM}@2025.7.1`, "."];
      await writeFile(join(root, ".mcp.json"), JSON.stringify(config), "utf8");
      const real = globalThis.fetch;
      vi.stubGlobal("fetch", (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        String(input) === `https://registry.npmjs.org/@modelcontextprotocol%2Fserver-filesystem/2025.7.1`
          ? Response.json({ version: "2025.7.1", dist: { integrity: "sha512-filesystem-2025.7.1" } })
          : real(input, init)) as typeof fetch);
      const osv = fakeOsv(records());
      const review = await run(root, () => runReview({ ...options(root, { advisoryFetch: osv.fetch }), acceptAll: true }));
      expect(review.stdout).toContain(`no known advisories for ${FILESYSTEM}@2025.7.1 (osv.dev)`);
      // Only the server under review is asked about.
      expect(osv.queries).toEqual([{ package: { ecosystem: "npm", name: FILESYSTEM }, version: "2025.7.1" }]);

      // And back to the affected release: each advisory under the server, with the verdict check will reach.
      config.mcpServers["filesystem"]!.args = ["-y", `${FILESYSTEM}@0.6.2`, "."];
      await writeFile(join(root, ".mcp.json"), JSON.stringify(config), "utf8");
      vi.unstubAllGlobals();
      registries();
      const back = await run(root, () => runReview({ ...options(root, { advisoryFetch: fakeOsv(records()).fetch }), acceptAll: true }));
      expect(back.stdout).toMatch(/high advisory\S* GHSA-hc55-p739-j48w for @modelcontextprotocol\/server-filesystem@0\.6\.2:\S* check fails on it \(policy\.advisories\.failOn is high\)/);
      expect(back.result).toBe(EXIT_CLEAN);
    },
    TIMEOUT_MS * 4,
  );
});

// ------------------------------------------------------------------------------- the comment

describe("the pull request comment and the CI reports", () => {
  const base: AuditReport = { changes: [], unreachable: [], serversChecked: 1, lockPath: "mcp.lock" };
  const advisory = {
    server: "filesystem",
    ecosystem: "npm" as const,
    name: FILESYSTEM,
    version: "0.6.2",
    id: "GHSA-hc55-p739-j48w",
    aliases: ["CVE-2025-53110"],
    severity: "high" as const,
    summary: "A summary with a [link](https://evil.example) and @someone in it",
    fixed: "2025.7.1",
    url: "https://osv.dev/vulnerability/GHSA-hc55-p739-j48w",
  };

  it("says nothing for advisories alone that fail nothing, as for anything beside the verdict", () => {
    expect(renderMarkdownReport({ ...base, advisories: { status: "checked", source: "osv.dev", lookedUp: 1, found: [advisory], notLookedUp: [] } })).toBeNull();
  });

  it("fails the server's JUnit case and is a Code Quality blocker only when the policy fails the check", () => {
    const report = (fails: boolean): AuditReport => ({
      ...base,
      servers: ["filesystem"],
      advisories: { status: "checked", source: "osv.dev", lookedUp: 1, failOn: "high", found: [{ ...advisory, ...(fails ? { fails: true as const } : {}) }], notLookedUp: [] },
    });
    expect(renderJunitReport(report(true))).toContain('<failure type="advisory" message="1 known advisory(ies) at or above policy.advisories.failOn">');
    expect(renderJunitReport(report(false))).not.toContain("<failure");
    expect(renderJunitReport(report(false))).toContain("advisory @modelcontextprotocol/server-filesystem@0.6.2: high GHSA-hc55-p739-j48w");
    const issues = (fails: boolean) => JSON.parse(renderCodeQualityReport(report(fails))) as Array<{ check_name: string; severity: string }>;
    expect(issues(true)).toEqual([expect.objectContaining({ check_name: "server.artifact.advisory", severity: "blocker" })]);
    expect(issues(false)).toEqual([expect.objectContaining({ check_name: "server.artifact.advisory", severity: "info" })]);
  });

  it("escapes OSV's text, and links only the record it builds from the id", () => {
    const body = renderMarkdownReport({ ...base, advisories: { status: "checked", source: "osv.dev", lookedUp: 1, failOn: "high", found: [{ ...advisory, fails: true }], notLookedUp: [] } })!;
    expect(body).toContain("[GHSA-hc55-p739-j48w](https://osv.dev/vulnerability/GHSA-hc55-p739-j48w)");
    expect(body).not.toContain("](https://evil.example)");
    expect(body).not.toMatch(/@someone/);
  });
});
