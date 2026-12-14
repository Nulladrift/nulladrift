/**
 * A server pinned to one exact npm or PyPI release still runs whatever its dependencies' ranges
 * match on the day the launcher installs it: `npx pkg@1.2.3` and `uvx pkg==1.2.3` resolve the
 * release's own dependencies at launch. The lock pins the release and rightly nothing below it, so
 * this is said beside the verdict, with how to pin the rest, and never decides anything.
 *
 * These are the releases that are told so, the ones that are not, the words, every place it is
 * said, and that saying it changes no exit code, no lock and no digest.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import type { CommonOptions } from "../src/commands/options";
import { runPush } from "../src/commands/push";
import { EXIT_CLEAN, EXIT_DRIFT } from "../src/lib/exit";
import { npmFloatingDependencies, pypiFloatingDependencies, resolveArtifact, resolveReference } from "../src/lock/provenance";
import { floatingDependenciesLine, floatingDependenciesNotes } from "../src/report/floating";
import { renderHumanReport } from "../src/report/human";
import { renderJsonReport } from "../src/report/json";
import { renderMarkdownReport } from "../src/report/markdown";
import { readCheckReport } from "../src/report/read";
import { renderSarifReport } from "../src/report/sarif";
import type { AuditReport, FloatingDependencies } from "../src/report/types";
import { settingsNotFound } from "./helpers";

const FILESYSTEM = "@modelcontextprotocol/server-filesystem";
const DIGEST = `sha256:${"d".repeat(64)}`;

describe("which npm releases leave dependencies to npx", () => {
  const deps = { zod: "^4.2.0", diff: "^8.0.3", minimatch: "^11.0.8" };

  it("one with dependencies, no shrinkwrap and nothing bundled: every dependency", () => {
    expect(npmFloatingDependencies({ version: "2.4.2", _hasShrinkwrap: false, dependencies: deps })).toBe(3);
    // A registry that does not say is not taken to mean a shrinkwrap.
    expect(npmFloatingDependencies({ version: "2.4.2", dependencies: deps })).toBe(3);
  });

  it("none for one that ships npm-shrinkwrap.json, which npm installs from exactly", () => {
    expect(npmFloatingDependencies({ version: "7.3.0", _hasShrinkwrap: true, dependencies: deps })).toBe(0);
    // Only the boolean: a string is not the registry saying so.
    expect(npmFloatingDependencies({ version: "7.3.0", _hasShrinkwrap: "true", dependencies: deps })).toBe(3);
  });

  it("none for one with no dependencies", () => {
    expect(npmFloatingDependencies({ version: "1.0.0", _hasShrinkwrap: false })).toBe(0);
    expect(npmFloatingDependencies({ version: "1.0.0", dependencies: {} })).toBe(0);
    expect(npmFloatingDependencies({ version: "1.0.0", dependencies: null })).toBe(0);
  });

  it("none for one that bundles every dependency in its tarball, in either spelling or as true", () => {
    expect(npmFloatingDependencies({ dependencies: deps, bundleDependencies: ["zod", "diff", "minimatch"] })).toBe(0);
    expect(npmFloatingDependencies({ dependencies: deps, bundledDependencies: ["minimatch", "diff", "zod"] })).toBe(0);
    expect(npmFloatingDependencies({ dependencies: deps, bundleDependencies: true })).toBe(0);
  });

  it("only what it does not bundle, when it bundles some", () => {
    expect(npmFloatingDependencies({ dependencies: deps, bundleDependencies: ["zod"] })).toBe(2);
  });

  it("counts optional dependencies and the peers npm installs, not peers marked optional", () => {
    expect(
      npmFloatingDependencies({
        dependencies: { zod: "^4" },
        optionalDependencies: { fsevents: "^2", zod: "^4" },
        peerDependencies: { react: "^19", typescript: "^5" },
        peerDependenciesMeta: { typescript: { optional: true } },
      }),
    ).toBe(3);
  });
});

describe("which PyPI releases leave dependencies to the installer", () => {
  it("one that requires anything: one count per requirement, never one line each", () => {
    expect(pypiFloatingDependencies(["httpx>=0.27", "mcp<3,>=2.3", 'tomli>=2; python_version < "3.11"'])).toBe(3);
  });

  it("none for one with no requires_dist, which PyPI writes as null", () => {
    expect(pypiFloatingDependencies(null)).toBe(0);
    expect(pypiFloatingDependencies(undefined)).toBe(0);
    expect(pypiFloatingDependencies([])).toBe(0);
  });

  it("leaves out what only an extra installs", () => {
    expect(pypiFloatingDependencies(['pytest>=8; extra == "dev"', "ruff ; extra=='lint'"])).toBe(0);
    expect(pypiFloatingDependencies(["mcp>=2", 'pytest>=8; extra == "dev"'])).toBe(1);
  });
});

/** A registry that answers from a table, and records what it was asked. */
function table(routes: Record<string, unknown>) {
  const asked: string[] = [];
  const fake = (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    return Object.hasOwn(routes, url) ? Response.json(routes[url]) : new Response(null, { status: 404 });
  }) as typeof fetch;
  return { fetch: fake, asked };
}

describe("read from the answer the pin is read from", () => {
  it("npm: the same one request, and a pin with nothing added to it", async () => {
    const { fetch, asked } = table({
      [`https://registry.npmjs.org/@modelcontextprotocol%2Fserver-filesystem/2.4.2`]: {
        version: "2.4.2",
        dist: { integrity: "sha512-fs" },
        _hasShrinkwrap: false,
        dependencies: { zod: "^4.2.0", diff: "^8.0.3" },
      },
    });
    const reference = { ecosystem: "npm" as const, name: FILESYSTEM, requested: "2.4.2" };
    const resolved = await resolveArtifact(reference, { fetch });
    expect(resolved).toEqual({
      provenance: { ecosystem: "npm", name: FILESYSTEM, version: "2.4.2", integrity: "sha512-fs", requested: "2.4.2" },
      floatingDependencies: 2,
    });
    expect(asked).toHaveLength(1);
    // What the lock gets is the pin as it always was.
    expect(await resolveReference(reference, { fetch })).toEqual(resolved?.provenance);
  });

  it("PyPI: requires_dist from the release's own JSON, with and without", async () => {
    const { fetch, asked } = table({
      "https://pypi.org/pypi/mcp-server-fetch/2026.12.5/json": { info: { version: "2026.12.5", requires_dist: ["httpx>=0.27", "mcp<3,>=2.3"] }, urls: [] },
      "https://pypi.org/pypi/standalone/1.0/json": { info: { version: "1.0", requires_dist: null }, urls: [] },
    });
    expect(await resolveArtifact({ ecosystem: "pypi", name: "mcp-server-fetch", requested: "2026.12.5" }, { fetch })).toEqual({
      provenance: { ecosystem: "pypi", name: "mcp-server-fetch", version: "2026.12.5", requested: "2026.12.5" },
      floatingDependencies: 2,
    });
    expect((await resolveArtifact({ ecosystem: "pypi", name: "standalone", requested: "1.0" }, { fetch }))?.floatingDependencies).toBe(0);
    expect(asked).toHaveLength(2);
  });

  it("nothing for an image by digest or a file, which bring their dependencies with them", async () => {
    const { fetch, asked } = table({});
    const image = await resolveArtifact({ ecosystem: "oci", name: "mcp/fetch", requested: DIGEST, digest: DIGEST }, { fetch });
    expect(image).toEqual({ provenance: { ecosystem: "oci", name: "mcp/fetch", integrity: DIGEST, requested: DIGEST } });
    expect(asked).toHaveLength(0);
  });
});

describe("the words", () => {
  const npm: FloatingDependencies = { server: "filesystem", ecosystem: "npm", name: FILESYSTEM, version: "2.4.2", dependencies: 5 };

  it("names the pinned release, says its dependencies resolve at launch, and how to pin them", () => {
    expect(floatingDependenciesLine(npm)).toBe(
      `${FILESYSTEM}@2.4.2 is pinned, but its 5 dependencies resolve at launch, so a new release of one can change what runs with mcp.lock unchanged. ` +
        "To pin them too, run the server from a container image pinned by digest, or install it from a lockfile: a release that ships npm-shrinkwrap.json, or a project install with a committed lockfile.",
    );
  });

  it("spells a PyPI release with ==, and its own lockfile fix", () => {
    const line = floatingDependenciesLine({ server: "fetch", ecosystem: "pypi", name: "mcp-server-fetch", version: "2026.12.5", dependencies: 1 });
    expect(line).toContain("mcp-server-fetch==2026.12.5 is pinned, but its one dependency resolves at launch, so a new release of it can change");
    expect(line).toContain("To pin it too, run the server from a container image pinned by digest, or install it from a lockfile, such as a project environment installed from a committed uv.lock.");
    expect(line).not.toContain("shrinkwrap");
  });

  it("escapes what the config and the registry wrote", () => {
    const line = floatingDependenciesLine({ ...npm, name: "pkg\u001b[2J", version: "1.0.0\u009b31m" });
    expect(line).not.toContain("\u001b");
    expect(line).not.toContain("\u009b");
    expect(floatingDependenciesNotes([{ ...npm, server: "fs\u001b[32m" }])[0]).not.toContain("\u001b");
  });
});

describe("in each report format", () => {
  const entries: FloatingDependencies[] = [
    { server: "fetch", ecosystem: "pypi", name: "mcp-server-fetch", version: "2026.12.5", dependencies: 8 },
    { server: "filesystem", ecosystem: "npm", name: FILESYSTEM, version: "2.4.2", dependencies: 5 },
  ];
  const report: AuditReport = { changes: [], unreachable: [], serversChecked: 3, lockPath: "mcp.lock", floatingDependencies: entries };

  it("lists each server once in the human report, and still calls a clean run clean", () => {
    const text = renderHumanReport(report);
    expect(text).toContain("2 server(s) are pinned, but not their dependencies:");
    expect(text.split("resolve at launch")).toHaveLength(3);
    expect(text).toContain("This did not change the verdict.");
    expect(text).toContain("3 server(s) match mcp.lock");
  });

  it("is floatingDependencies in --json, counted in the summary, and leaves exitCode alone", () => {
    const json = JSON.parse(renderJsonReport(report, EXIT_CLEAN)) as Record<string, any>;
    expect(json["floatingDependencies"]).toEqual(entries);
    expect(json["summary"].floatingDependencies).toBe(2);
    expect(json["exitCode"]).toBe(EXIT_CLEAN);
    const none = JSON.parse(renderJsonReport({ ...report, floatingDependencies: undefined }, EXIT_CLEAN)) as Record<string, any>;
    expect(none["floatingDependencies"]).toEqual([]);
    expect(none["summary"].floatingDependencies).toBe(0);
  });

  it("survives comment --report, which reads the JSON back, and is refused when malformed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nulladrift-deps-report-"));
    try {
      const path = join(dir, "report.json");
      await writeFile(path, renderJsonReport(report, EXIT_CLEAN), "utf8");
      expect((await readCheckReport(path)).report.floatingDependencies).toEqual(entries);

      // A report written before this field existed still reads.
      const older = JSON.parse(renderJsonReport(report, EXIT_CLEAN)) as Record<string, unknown>;
      delete older["floatingDependencies"];
      await writeFile(path, JSON.stringify(older), "utf8");
      expect((await readCheckReport(path)).report.floatingDependencies).toBeUndefined();

      await writeFile(path, JSON.stringify({ ...older, floatingDependencies: [{ ...entries[0], dependencies: "8" }] }), "utf8");
      await expect(readCheckReport(path)).rejects.toThrow(/floatingDependencies/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("is a SARIF note under its own rule, which is not a change kind", () => {
    const sarif = JSON.parse(renderSarifReport(report)) as any;
    const rule = sarif.runs[0].tool.driver.rules.find((entry: any) => entry.id === "server.dependencies.floating");
    expect(rule?.defaultConfiguration.level).toBe("note");
    expect(sarif.runs[0].results).toEqual([
      expect.objectContaining({ ruleId: "server.dependencies.floating", level: "note", partialFingerprints: { "mcpAuditChange/v1": "fetch/dependencies" } }),
      expect.objectContaining({ ruleId: "server.dependencies.floating", level: "note", partialFingerprints: { "mcpAuditChange/v1": "filesystem/dependencies" } }),
    ]);
    const without = JSON.parse(renderSarifReport({ ...report, floatingDependencies: [] })) as any;
    expect(without.runs[0].tool.driver.rules.map((entry: any) => entry.id)).not.toContain("server.dependencies.floating");
  });

  it("is collapsed in a pull request comment that has something else to say, and never a comment on its own", () => {
    expect(renderMarkdownReport(report)).toBeNull();
    const body = renderMarkdownReport({
      ...report,
      changes: [{ kind: "tool.added", severity: "medium", server: "fetch", member: "fetch_raw", summary: "new tool" }],
    });
    expect(body).toContain("<details><summary>2 servers are pinned, but not their dependencies</summary>");
    expect(body).toContain("- `fetch`: mcp-server-fetch==2026.12.5 is pinned, but its 8 dependencies resolve at launch");
    expect(body).toContain("It did not affect the result.");
  });
});

/*
 * End to end: launcher stand-ins that ignore their arguments and start the fixture server, and a
 * registry answering from a table, so nothing leaves this machine except a push to a control
 * plane on it.
 */
describe("init, check and push", () => {
  const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
  const TIMEOUT_MS = 20_000;
  const dirs: string[] = [];
  let controlPlane: Server;
  let apiUrl = "";

  beforeAll(async () => {
    controlPlane = createServer((request, response) => {
      if (settingsNotFound(request, response)) return;
      request.resume();
      request.on("end", () =>
        response.writeHead(201, { "content-type": "application/json" }).end(
          JSON.stringify({ readingId: "0123456789abcdef", verdict: "clean", exitCode: 0, changes: [], decision: { blocked: false, reasons: [] }, url: `${apiUrl}/r/1` }),
        ),
      );
    });
    await new Promise<void>((resolve) => controlPlane.listen(0, "127.0.0.1", resolve));
    apiUrl = `http://127.0.0.1:${(controlPlane.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => controlPlane.close(() => resolve())));

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  /**
   * The registries. `told` false answers with the pins alone, as a registry that said nothing about
   * dependencies would; anything else is what the release says about its dependencies.
   */
  function registry(told: boolean | "changed" = true): typeof fetch {
    const real = globalThis.fetch;
    const npm = (version: string, integrity: string, extra: Record<string, unknown>) => ({ version, dist: { integrity }, ...(told === false ? {} : extra) });
    const deps = { zod: "^4.2.0", diff: "^8.0.3", minimatch: "^11.0.8", "@modelcontextprotocol/node": "^2.1.1", "@modelcontextprotocol/server": "^2.3.1" };
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/@modelcontextprotocol%2Fserver-filesystem/2.4.2")) {
        // Changed: upstream ships a shrinkwrap in place, which is not a change to anything the lock pins.
        return Response.json(npm("2.4.2", "sha512-filesystem", told === "changed" ? { _hasShrinkwrap: true, dependencies: deps } : { _hasShrinkwrap: false, dependencies: deps }));
      }
      if (url.endsWith("/@modelcontextprotocol%2Fserver-memory/latest")) return Response.json(npm("2.2.1", "sha512-memory", { _hasShrinkwrap: false, dependencies: deps }));
      if (url.endsWith("/twilio-cli/7.3.0")) return Response.json(npm("7.3.0", "sha512-twilio", { _hasShrinkwrap: true, dependencies: deps }));
      if (url.endsWith("/standalone/1.0.0")) return Response.json(npm("1.0.0", "sha512-standalone", { _hasShrinkwrap: false }));
      if (url.endsWith("/bundler/1.0.0")) return Response.json(npm("1.0.0", "sha512-bundler", { _hasShrinkwrap: false, dependencies: { zod: "^4" }, bundleDependencies: ["zod"] }));
      if (url.endsWith("/mcp-server-fetch/2026.12.5/json")) {
        return Response.json({ info: { version: "2026.12.5", ...(told === false ? {} : { requires_dist: ["httpx>=0.27", "mcp<3,>=2.3", "pydantic>=2.0.0"] }) }, urls: [] });
      }
      if (url.endsWith("/mcp-plain/1.0/json")) return Response.json({ info: { version: "1.0", requires_dist: null }, urls: [] });
      if (url.startsWith(apiUrl)) return real(input, init);
      return new Response(null, { status: 404 });
    }) as typeof fetch;
  }

  async function project(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "nulladrift-deps-"));
    dirs.push(root);
    await mkdir(join(root, "bin"));
    const launcher = async (name: string) => {
      const path = join(root, "bin", name);
      await writeFile(path, `#!/usr/bin/env node\nawait import(${JSON.stringify(pathToFileURL(SERVER).href)});\n`, "utf8");
      await chmod(path, 0o755);
      return path;
    };
    const [npx, uvx, docker] = [await launcher("npx"), await launcher("uvx"), await launcher("docker")];
    await writeFile(join(root, "server.mjs"), `await import(${JSON.stringify(pathToFileURL(SERVER).href)});\n`, "utf8");
    const servers = {
      filesystem: { command: npx, args: ["-y", `${FILESYSTEM}@2.4.2`, "."] },
      shrinkwrapped: { command: npx, args: ["-y", "twilio-cli@7.3.0"] },
      standalone: { command: npx, args: ["-y", "standalone@1.0.0"] },
      bundler: { command: npx, args: ["-y", "bundler@1.0.0"] },
      fetch: { command: uvx, args: ["mcp-server-fetch==2026.12.5"] },
      plain: { command: uvx, args: ["mcp-plain==1.0"] },
      image: { command: docker, args: ["run", "-i", "--rm", `mcp/everything@${DIGEST}`] },
      local: { command: process.execPath, args: ["./server.mjs"] },
      // No version: the invocation floats, which is the other finding, and this one is not said as well.
      memory: { command: npx, args: ["-y", "@modelcontextprotocol/server-memory"] },
    };
    await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: servers }), "utf8");
    return root;
  }

  // Advisories off: they are not what this tests, and they have tests of their own (advisories.test.ts).
  function options(root: string, overrides: Partial<CommonOptions> = {}): CommonOptions {
    return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: TIMEOUT_MS, startServers: true, allowUnreachable: false, format: "human", provenance: true, advisories: false, ...overrides };
  }

  /** Everything written to stdout and stderr while `body` runs, with no home directory to read config from. */
  async function captured<T>(root: string, body: () => Promise<T>): Promise<{ result: T; output: string }> {
    const saved = { HOME: process.env["HOME"], GITHUB_ACTIONS: process.env["GITHUB_ACTIONS"], NULLADRIFT_ID_TOKEN: process.env["NULLADRIFT_ID_TOKEN"] };
    process.env["HOME"] = join(root, "home");
    delete process.env["GITHUB_ACTIONS"];
    delete process.env["NULLADRIFT_ID_TOKEN"];
    const writes = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)] as const;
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
      process.stdout.write = writes[0];
      process.stderr.write = writes[1];
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  const said = (output: string) => output.split("resolve at launch").length - 1;

  it(
    "says it once for each pinned release that leaves dependencies to the launcher, and nothing else changes",
    async () => {
      const root = await project();
      vi.stubGlobal("fetch", registry());

      const init = await captured(root, () => runInit(options(root)));
      expect(init.result).toBe(EXIT_CLEAN);
      expect(said(init.output)).toBe(2);
      expect(init.output).toContain(`${FILESYSTEM}@2.4.2 is pinned, but its 5 dependencies resolve at launch`);
      expect(init.output).toContain("mcp-server-fetch==2026.12.5 is pinned, but its 3 dependencies resolve at launch");
      // Neither the shrinkwrapped, the dependency-free, the bundling nor the unpinned; an image or a file never could be.
      for (const quiet of ["twilio-cli@7.3.0", "standalone@1.0.0", "bundler@1.0.0", "mcp-plain==1.0", "@modelcontextprotocol/server-memory@2.2.1"]) {
        expect(init.output).not.toContain(`${quiet} is pinned`);
      }
      // The unpinned one gets the floating-version advice, and only that.
      expect(init.output).toContain("@modelcontextprotocol/server-memory runs whatever version was published last");

      // The lock records the release and nothing about what it depends on.
      const lock = await readFile(join(root, "mcp.lock"), "utf8");
      expect(lock).not.toMatch(/floatingDependencies|_hasShrinkwrap|requires_dist|minimatch/);

      const check = await captured(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_CLEAN);
      expect(check.output).toContain("2 server(s) are pinned, but not their dependencies:");
      expect(said(check.output)).toBe(2);
      expect(check.output).toContain("9 server(s) match");

      const json = await captured(root, () => runCheck(options(root, { format: "json" })));
      expect(json.result).toBe(EXIT_CLEAN);
      const report = JSON.parse(json.output) as { exitCode: number; summary: { drifted: number; floatingDependencies: number }; floatingDependencies: FloatingDependencies[] };
      expect(report.exitCode).toBe(EXIT_CLEAN);
      expect(report.summary).toMatchObject({ drifted: 0, floatingDependencies: 2 });
      expect(report.floatingDependencies).toEqual([
        { server: "filesystem", ecosystem: "npm", name: FILESYSTEM, version: "2.4.2", dependencies: 5 },
        { server: "fetch", ecosystem: "pypi", name: "mcp-server-fetch", version: "2026.12.5", dependencies: 3 },
      ].sort((a, b) => a.server.localeCompare(b.server)));

      const sarif = JSON.parse((await captured(root, () => runCheck(options(root, { format: "sarif" })))).output) as any;
      expect(sarif.runs[0].results.filter((result: any) => result.ruleId === "server.dependencies.floating")).toHaveLength(2);

      // What the release says about its dependencies moving is not drift: the lock never held it.
      vi.stubGlobal("fetch", registry("changed"));
      const moved = await captured(root, () => runCheck(options(root)));
      expect(moved.result).toBe(EXIT_CLEAN);
      expect(said(moved.output)).toBe(1);
      expect(moved.output).not.toContain(`${FILESYSTEM}@2.4.2 is pinned`);

      // Nothing read, nothing said: a pin carried through an outage tells nothing about dependencies.
      const offline = await captured(root, () => runCheck(options(root, { provenance: false })));
      expect(offline.result).toBe(EXIT_CLEAN);
      expect(said(offline.output)).toBe(0);

      vi.stubGlobal("fetch", registry());
      const push = await captured(root, () => runPush({ ...options(root), apiUrl, token: "ndft_test", project: "web" }));
      expect(push.result).toBe(EXIT_CLEAN);
      expect(said(push.output)).toBe(2);
      expect(push.output).toContain(`note: filesystem: ${FILESYSTEM}@2.4.2 is pinned, but its 5 dependencies resolve at launch`);
    },
    TIMEOUT_MS * 8,
  );

  it(
    "writes the same lock, byte for byte, whatever the registry said about dependencies",
    async () => {
      const root = await project();
      const lockAfter = async (told: boolean | "changed") => {
        vi.stubGlobal("fetch", registry(told));
        const init = await captured(root, () => runInit({ ...options(root), force: true }));
        expect(init.result).toBe(EXIT_CLEAN);
        return { said: said(init.output), lock: await readFile(join(root, "mcp.lock"), "utf8") };
      };
      const told = await lockAfter(true);
      const silent = await lockAfter(false);
      const changed = await lockAfter("changed");
      expect([told.said, silent.said, changed.said]).toEqual([2, 0, 1]);
      // Every pin and every digest the same: the finding is never written, so it can never drift.
      expect(silent.lock).toBe(told.lock);
      expect(changed.lock).toBe(told.lock);
    },
    TIMEOUT_MS * 4,
  );

  it(
    "still exits on drift as it did, with the finding beside it",
    async () => {
      const root = await project();
      vi.stubGlobal("fetch", registry());
      expect((await captured(root, () => runInit(options(root)))).result).toBe(EXIT_CLEAN);
      // A different release of the pinned package: drift, and the verdict is what it always was.
      const lock = JSON.parse(await readFile(join(root, "mcp.lock"), "utf8")) as { subjects: Record<string, { provenance?: { integrity?: string } }> };
      lock.subjects["filesystem"]!.provenance!.integrity = "sha512-approved-earlier";
      await writeFile(join(root, "mcp.lock"), `${JSON.stringify(lock, null, 2)}\n`, "utf8");
      const check = await captured(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_DRIFT);
      expect(check.output).toContain("server.artifact.substituted");
      expect(said(check.output)).toBe(2);
    },
    TIMEOUT_MS * 3,
  );

  it(
    "says nothing of an npx package the project has installed, since its own lockfile decides the tree",
    async () => {
      const root = await project();
      await mkdir(join(root, "node_modules", "@modelcontextprotocol", "server-filesystem"), { recursive: true });
      await writeFile(join(root, "node_modules", "@modelcontextprotocol", "server-filesystem", "package.json"), "{}", "utf8");
      vi.stubGlobal("fetch", registry());
      const init = await captured(root, () => runInit(options(root)));
      expect(init.result).toBe(EXIT_CLEAN);
      expect(init.output).not.toContain(`${FILESYSTEM}@2.4.2 is pinned`);
      expect(said(init.output)).toBe(1);
    },
    TIMEOUT_MS * 3,
  );
});
