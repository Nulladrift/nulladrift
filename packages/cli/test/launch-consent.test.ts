/**
 * `init` and `review` start the servers a config names, and a config is a checkout's to write. Run
 * on a contributor's branch, `review` started the branch's new command before it showed anything,
 * and only then said it needed a terminal. Now every launch the lock does not pin as it starts now
 * is shown first and asked about at a terminal; with none, nothing starts unless --start-servers.
 *
 * The servers here say when they start: `marker.mjs` writes a file, then runs the wire fixture.
 */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const answers: string[] = [];
const asked: string[] = [];

vi.mock("node:readline/promises", () => ({
  createInterface: () => ({
    question: async (prompt: string) => {
      asked.push(prompt);
      return answers.shift() ?? "n";
    },
    close: () => {},
  }),
}));

const { runInit } = await import("../src/commands/init");
const { runReview } = await import("../src/commands/review");
const { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE } = await import("../src/lib/exit");
const { readLockfile } = await import("../src/lock/io");
type CommonOptions = import("../src/commands/options").CommonOptions;

const WIRE = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const TIMEOUT = 30_000;

let root: string;
let marker: string;
let previousHome: string | undefined;
let ttyIn: unknown;
let ttyOut: unknown;

const terminal = (on: boolean) => {
  Object.defineProperty(process.stdin, "isTTY", { value: on ? true : undefined, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: on ? true : undefined, configurable: true });
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nulladrift-launch-consent-"));
  marker = join(root, "STARTED");
  previousHome = process.env["HOME"];
  process.env["HOME"] = join(root, "home");
  ttyIn = process.stdin.isTTY;
  ttyOut = process.stdout.isTTY;
  terminal(false);
  answers.length = 0;
  asked.length = 0;
  await writeFile(join(root, "marker.mjs"), 'import { appendFileSync } from "node:fs";\nimport { pathToFileURL } from "node:url";\nappendFileSync(process.argv[2], "started\\n");\nawait import(pathToFileURL(process.argv[3]).href);\n');
});

afterEach(async () => {
  Object.defineProperty(process.stdin, "isTTY", { value: ttyIn, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: ttyOut, configurable: true });
  if (previousHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = previousHome;
  await rm(root, { recursive: true, force: true });
});

function options(extra: Partial<CommonOptions> = {}): CommonOptions {
  return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: TIMEOUT, allowUnreachable: false, format: "human", provenance: false, ...extra };
}

/** The project's config: one server, started through the marker, with these extra arguments. */
async function configure(...extra: string[]): Promise<void> {
  const server = { command: process.execPath, args: [join(root, "marker.mjs"), marker, WIRE, ...extra], env: { NULLADRIFT_FIXTURE_VARIANT: "base" } };
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { fixture: server } }), "utf8");
}

async function captured<T>(run: () => Promise<T>): Promise<{ result: T; output: string }> {
  const out: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
  try {
    const result = await run();
    // eslint-disable-next-line no-control-regex -- colour codes start with ESC, which is what is being removed
    return { result, output: out.join("").replace(/\x1b\[[0-9;]*m/g, "") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

/**
 * A lock that pins the server as `configure()` names it, written by init with --start-servers, and
 * the file it runs by its hash (a file is read on this machine, never fetched); the marker cleared after.
 */
async function pinned(): Promise<void> {
  await configure();
  expect((await captured(() => runInit(options({ startServers: true, provenance: true })))).result).toBe(EXIT_CLEAN);
  expect((await readLockfile(join(root, "mcp.lock"))).subjects["fixture"]).toMatchObject({ provenance: { ecosystem: "file" } });
  await rm(marker, { force: true });
}

describe("init", () => {
  it("with no terminal, starts nothing, shows the command, and writes no lock", async () => {
    await configure("--flag");
    const { result, output } = await captured(() => runInit(options()));
    expect(result).toBe(EXIT_INCOMPLETE);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(root, "mcp.lock"))).toBe(false);
    expect(output).toContain("init would start 1 server that mcp.lock does not pin as it starts now");
    expect(output).toContain(`${process.execPath} ${join(root, "marker.mjs")} ${marker} ${WIRE} --flag`);
    expect(output).toContain("env NULLADRIFT_FIXTURE_VARIANT");
    expect(output).toContain("There is no terminal to ask, so nothing was started");
    expect(output).toContain("--start-servers");
  }, TIMEOUT);

  it("with --start-servers, shows the command and starts it", async () => {
    await configure();
    const { result, output } = await captured(() => runInit(options({ startServers: true })));
    expect(result).toBe(EXIT_CLEAN);
    expect(output).toContain("init is starting 1 server");
    expect(existsSync(marker)).toBe(true);
  }, TIMEOUT);

  it("at a terminal, asks before it starts anything, and starts nothing on anything but yes", async () => {
    await configure();
    terminal(true);
    answers.push("");
    const declined = await captured(() => runInit(options()));
    expect(declined.result).toBe(EXIT_INCOMPLETE);
    expect(asked).toEqual(["  Start it? [y/N] "]);
    expect(existsSync(marker)).toBe(false);
    expect(declined.output).toContain("Nothing was started.");

    answers.push("y");
    expect((await captured(() => runInit(options()))).result).toBe(EXIT_CLEAN);
    expect(existsSync(marker)).toBe(true);
  }, TIMEOUT * 2);

  it("with --force, starts what the lock being replaced pins without asking", async () => {
    await pinned();
    const { result } = await captured(() => runInit({ ...options(), force: true }));
    expect(result).toBe(EXIT_CLEAN);
    expect(existsSync(marker)).toBe(true);
  }, TIMEOUT * 2);
});

describe("review", () => {
  it("with no terminal, refuses before it starts anything", async () => {
    await pinned();
    await configure("--from-a-branch");
    const { result, output } = await captured(() => runReview({ ...options(), acceptAll: false }));
    expect(result).toBe(EXIT_INCOMPLETE);
    expect(output).toContain("review needs a terminal. Nothing was started.");
    expect(existsSync(marker)).toBe(false);
  }, TIMEOUT * 2);

  it("with --accept-all and no terminal, starts a launch the lock does not pin only with --start-servers", async () => {
    await pinned();
    await configure("--from-a-branch");
    const refused = await captured(() => runReview({ ...options(), acceptAll: true }));
    expect(refused.result).toBe(EXIT_INCOMPLETE);
    expect(existsSync(marker)).toBe(false);
    expect(refused.output).toContain("it starts differently than mcp.lock pins it");
    expect(refused.output).toContain("--from-a-branch");

    const started = await captured(() => runReview({ ...options({ startServers: true }), acceptAll: true }));
    expect(started.result).toBe(EXIT_CLEAN);
    expect(existsSync(marker)).toBe(true);
    expect((await readLockfile(join(root, "mcp.lock"))).subjects["fixture"]).toMatchObject({ transport: { args: expect.arrayContaining(["--from-a-branch"]) } });
  }, TIMEOUT * 2);

  it("starts a launch the lock pins as it starts now without asking", async () => {
    await pinned();
    const { result } = await captured(() => runReview({ ...options(), acceptAll: true }));
    expect(result).toBe(EXIT_CLEAN);
    expect(existsSync(marker)).toBe(true);
  }, TIMEOUT * 2);

  it("at a terminal, asks about a changed launch before the changes, and starts nothing on no", async () => {
    await pinned();
    await configure("--from-a-branch");
    terminal(true);
    answers.push("n");
    const { result } = await captured(() => runReview({ ...options(), acceptAll: false }));
    expect(result).toBe(EXIT_INCOMPLETE);
    expect(asked).toEqual(["  Start it? [y/N] "]);
    expect(existsSync(marker)).toBe(false);

    answers.push("y", "n");
    const shown = await captured(() => runReview({ ...options(), acceptAll: false }));
    expect(asked.slice(1)).toEqual(["  Start it? [y/N] ", expect.stringContaining("Accept these")]);
    expect(shown.result).toBe(EXIT_DRIFT);
    expect(existsSync(marker)).toBe(true);
  }, TIMEOUT * 2);

  // The command is the pinned one; the file it runs is not. Read here even with --no-provenance.
  it("asks about a pinned command whose script changed since it was pinned", async () => {
    await pinned();
    await writeFile(join(root, "marker.mjs"), `${await readFile(join(root, "marker.mjs"), "utf8")}// changed on a branch\n`);
    const { result, output } = await captured(() => runReview({ ...options(), acceptAll: true }));
    expect(result).toBe(EXIT_INCOMPLETE);
    expect(output).toContain("the file it runs differs from the one mcp.lock pins");
    expect(existsSync(marker)).toBe(false);
  }, TIMEOUT * 2);
});
