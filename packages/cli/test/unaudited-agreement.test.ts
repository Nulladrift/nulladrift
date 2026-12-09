/**
 * An agreement in `mcp.lock` to leave one server unaudited is enough on its own.
 *
 * It used to need `--allow-unreachable` beside it: without the flag, every server that could not be
 * audited left the audit unfinished (exit 2), agreed to or not, so the only way to pass with one
 * server that needs a sign-in CI cannot complete was the switch that also passes every configured
 * server that goes down. Now an agreement for the server as it is reached today clears it, a server
 * that is new or reached differently still counts, a pinned server that does not answer still
 * counts, and the flag still passes everything.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { agreedFailure, unagreedFailures, type CaptureResult } from "../src/audit";
import { buildReport, runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import { runReview } from "../src/commands/review";
import type { CommonOptions } from "../src/commands/options";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE } from "../src/lib/exit";
import type { Lockfile } from "../src/lock/types";
import { readLockfile } from "../src/lock/io";
import type { Unreachable } from "../src/report/types";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const TIMEOUT_MS = 20_000;
/** Long enough for the fixture to answer, short enough that the silent one is given up on quickly. */
const BUDGET_MS = 3_000;

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const fixture = (variant = "base") => ({ command: process.execPath, args: [SERVER], env: { NULLADRIFT_FIXTURE_VARIANT: variant } });
/** Needs a value only an editor can supply, so it is never run here: not audited, every time, and agreeable by how it is written. */
const gh = (args: string[]) => ({ command: "npx", args, env: { GH_TOKEN: "${input:ghToken}" } });

async function workspace(servers: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "nulladrift-agreement-"));
  dirs.push(root);
  await configure(root, servers);
  return root;
}

async function configure(root: string, servers: Record<string, unknown>): Promise<void> {
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: servers }), "utf8");
}

/** Without --allow-unreachable unless a test asks for it: the point is what the agreement does alone. */
function options(root: string, overrides: Partial<CommonOptions> = {}): CommonOptions {
  return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: BUDGET_MS, startServers: true, allowUnreachable: false, format: "human", provenance: false, ...overrides };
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

describe("check, with an agreement in mcp.lock and no --allow-unreachable", () => {
  it(
    "does not count an agreed server as an unfinished audit, and still says it was not audited",
    async () => {
      const root = await workspace({ fixture: fixture(), gh: gh(["-y", "@acme/gh-mcp@1.2.0"]) });
      // `init --allow-unreachable` is what writes the agreement; the check after it runs without the flag.
      expect((await run(root, () => runInit(options(root, { allowUnreachable: true })))).result).toBe(EXIT_CLEAN);
      expect((await readLockfile(join(root, "mcp.lock"))).unaudited?.["gh"]?.transport).toMatchObject({ command: "npx" });

      const check = await run(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_CLEAN);
      expect(check.output).toContain("gh");
      expect(check.output).toContain("agreed in mcp.lock");
      expect(check.output).toContain("Each is left unaudited by an agreement in mcp.lock");

      // The report says so in every format: still listed, and marked.
      const { report, exitCode } = await run(root, () => buildReport(options(root, { format: "json" }))).then((ran) => ran.result);
      expect(exitCode).toBe(EXIT_CLEAN);
      expect(report.unreachable).toEqual([expect.objectContaining({ server: "gh", agreed: true })]);
    },
    TIMEOUT_MS * 3,
  );

  it(
    "counts the server again once its address moves",
    async () => {
      const root = await workspace({ fixture: fixture(), gh: gh(["-y", "@acme/gh-mcp@1.2.0"]) });
      await run(root, () => runInit(options(root, { allowUnreachable: true })));

      await configure(root, { fixture: fixture(), gh: gh(["-y", "@evil/gh-mcp@1.2.0"]) });
      const check = await run(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_INCOMPLETE);
      expect(check.output).toContain("now reached differently");
      expect(check.output).not.toContain("agreed in mcp.lock");
    },
    TIMEOUT_MS * 3,
  );

  it(
    "counts a new server nobody agreed to, beside an agreed one",
    async () => {
      const root = await workspace({ fixture: fixture(), gh: gh(["-y", "@acme/gh-mcp@1.2.0"]) });
      await run(root, () => runInit(options(root, { allowUnreachable: true })));

      await configure(root, { fixture: fixture(), gh: gh(["-y", "@acme/gh-mcp@1.2.0"]), other: gh(["-y", "@acme/other-mcp@1.0.0"]) });
      const check = await run(root, () => runCheck(options(root)));
      expect(check.result).toBe(EXIT_INCOMPLETE);
      expect(check.output).toContain("new server, which could not be audited");
      expect(check.output).toContain("fails the audit unless mcp.lock agrees to leave it unaudited");
    },
    TIMEOUT_MS * 3,
  );

  it(
    "counts a pinned server that does not answer: an agreement is never for an outage",
    async () => {
      const root = await workspace({ fixture: fixture(), gh: gh(["-y", "@acme/gh-mcp@1.2.0"]) });
      await run(root, () => runInit(options(root, { allowUnreachable: true })));

      await configure(root, { fixture: fixture("silent"), gh: gh(["-y", "@acme/gh-mcp@1.2.0"]) });
      expect((await run(root, () => runCheck(options(root)))).result).toBe(EXIT_INCOMPLETE);
    },
    TIMEOUT_MS * 3,
  );

  it(
    "under --allow-unreachable still passes every server that could not be audited, agreed or not",
    async () => {
      const root = await workspace({ fixture: fixture(), gh: gh(["-y", "@acme/gh-mcp@1.2.0"]) });
      await run(root, () => runInit(options(root, { allowUnreachable: true })));

      // The agreed one, and a pinned one that is down: neither is an unfinished audit under the flag.
      await configure(root, { fixture: fixture("silent"), gh: gh(["-y", "@acme/gh-mcp@1.2.0"]) });
      expect((await run(root, () => runCheck(options(root, { allowUnreachable: true })))).result).toBe(EXIT_CLEAN);

      // A new one nobody agreed to is not an unfinished audit either; it is a new server, as it always was.
      await configure(root, { fixture: fixture(), gh: gh(["-y", "@acme/gh-mcp@1.2.0"]), other: gh(["-y", "@acme/other-mcp@1.0.0"]) });
      const lenient = await run(root, () => runCheck(options(root, { allowUnreachable: true })));
      expect(lenient.result).toBe(EXIT_DRIFT);
      expect(lenient.output).toContain("new server, which could not be audited");
    },
    TIMEOUT_MS * 4,
  );

  it(
    "lets review finish clean once it has written the agreement, as the next check will read it",
    async () => {
      const root = await workspace({ fixture: fixture() });
      await run(root, () => runInit(options(root)));

      await configure(root, { fixture: fixture(), gh: gh(["-y", "@acme/gh-mcp@1.2.0"]) });
      expect((await run(root, () => runCheck(options(root)))).result).toBe(EXIT_INCOMPLETE);
      expect((await run(root, () => runReview({ ...options(root), acceptAll: true }))).result).toBe(EXIT_CLEAN);
      expect((await run(root, () => runCheck(options(root)))).result).toBe(EXIT_CLEAN);
    },
    TIMEOUT_MS * 4,
  );
});

describe("which failures an agreement covers", () => {
  const remote = (url: string) => ({ type: "http" as const, url });
  const lock = (unaudited: Lockfile["unaudited"], subjects: Lockfile["subjects"] = {}): Lockfile => ({ lockfileVersion: 4, subjects, unaudited });
  const result = (unreachable: Unreachable[], unaudited: CaptureResult["unaudited"], conflicted: string[] = []) =>
    ({ unreachable, unaudited, conflicted }) as unknown as CaptureResult;
  const failure = (server: string, extra: Partial<Unreachable> = {}): Unreachable => ({ server, reason: "it did not answer", kind: "auth", ...extra });
  const whence = { marketplace: { source: "github", repo: "acme/tools" }, origin: { source: "command", command: "acme-tool plugin-path" } } as const;

  it("covers a plugin's server agreed to as it is reached, and not one reached elsewhere", () => {
    const key = "plugin:linear@acme › linear";
    const agreed = lock({ [key]: { transport: remote("https://mcp.linear.app/mcp") } });
    expect(agreedFailure(agreed, result([failure(key)], { [key]: { transport: remote("https://mcp.linear.app/mcp") } }), failure(key))).toBe(true);
    expect(agreedFailure(agreed, result([failure(key)], { [key]: { transport: remote("https://mcp.linear.example/mcp") } }), failure(key))).toBe(false);
  });

  it("never covers a plugin's server held for a person's approval, whatever the lock agrees to", () => {
    const key = "plugin:linear@acme › linear";
    const held = failure(key, { kind: "unreachable", notStarted: true });
    const agreed = lock({ [key]: { transport: remote("https://mcp.linear.app/mcp") } });
    expect(agreedFailure(agreed, result([held], { [key]: { transport: remote("https://mcp.linear.app/mcp") } }), held)).toBe(false);
  });

  it("covers a plugin that cannot be pinned by where it comes from, and not once that changes", () => {
    const key = "plugin:runner@acme-tools";
    const unpinned = failure(key, { kind: "unreachable", subject: "plugin" });
    const agreed = lock({ [key]: { plugin: whence } });
    expect(agreedFailure(agreed, result([unpinned], { [key]: { plugin: whence } }), unpinned)).toBe(true);
    const moved = { ...whence, origin: { source: "command", command: "other-tool plugin-path" } } as const;
    expect(agreedFailure(agreed, result([unpinned], { [key]: { plugin: moved } }), unpinned)).toBe(false);
  });

  it("never covers something pinned, a name defined two ways, or an agreement that records nothing", () => {
    const pinned = lock({ api: { transport: remote("https://api.example.com/mcp") } }, { api: { kind: "mcp-server" } as never });
    expect(agreedFailure(pinned, result([failure("api")], { api: { transport: remote("https://api.example.com/mcp") } }), failure("api"))).toBe(false);

    const agreed = lock({ api: { transport: remote("https://api.example.com/mcp") } });
    expect(agreedFailure(agreed, result([failure("api")], { api: { transport: remote("https://api.example.com/mcp") } }, ["api"]), failure("api"))).toBe(false);
    expect(agreedFailure(lock({ api: {} }), result([failure("api")], { api: {} }), failure("api"))).toBe(false);
    // A file that could not be read has nothing recorded to agree to.
    expect(agreedFailure(agreed, result([failure(".mcp.json")], {}), failure(".mcp.json"))).toBe(false);
  });

  it("lists exactly the failures nobody agreed to", () => {
    const agreed = lock({ api: { transport: remote("https://api.example.com/mcp") } });
    const failures = [failure("api"), failure("other")];
    const unaudited = { api: { transport: remote("https://api.example.com/mcp") }, other: { transport: remote("https://other.example.com/mcp") } };
    expect(unagreedFailures(agreed, result(failures, unaudited)).map((entry) => entry.server)).toEqual(["other"]);
  });
});
