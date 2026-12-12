/**
 * What `push` prints for a project past its plan's limit. From control plane 0.6.0 such a reading
 * is recorded in full, nothing is enforced, and the answer carries an `outside_plan` reason and
 * exit 0. The CLI printed every reason under "blocked", so a passing build read as a stopped one.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runPush } from "../src/commands/push";
import { EXIT_CLEAN, EXIT_DRIFT } from "../src/lib/exit";
import { settingsNotFound } from "./helpers";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));

interface Received {
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

let server: Server;
let origin = "";
const received: Received[] = [];
const dirs: string[] = [];
let answer: Record<string, unknown> = {};

const BLOCKING = { code: "blocking_severity", message: "description changed (37 → 101 characters)" };
const OUTSIDE = {
  code: "outside_plan",
  message: "web is outside the free plan's 3 projects: its readings are recorded in full, nothing is enforced on them, and nobody can rule on them until it is inside the plan.",
};
const answerWith = (exitCode: number, reasons: Array<{ code: string; message: string }>) => ({
  readingId: "0123456789abcdef",
  verdict: "blocked",
  exitCode,
  changes: [{ kind: "tool.description.changed", severity: "high", server: "wire", member: "echo", summary: BLOCKING.message }],
  decision: { blocked: true, reasons },
  url: `${origin}/r/1`,
});

beforeAll(async () => {
  server = createServer((request, response) => {
    if (settingsNotFound(request, response)) return;
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname === "/token") {
        // GitHub's endpoint, answering with a "token" that just says what it was minted for.
        return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ value: `minted-for:${url.searchParams.get("audience")}` }));
      }
      received.push({ body, headers: request.headers });
      response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

afterEach(async () => {
  received.length = 0;
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

/** A project with one real stdio server, and GitHub Actions' environment, for the length of `run`. */
async function inActions<T>(env: Record<string, string | undefined>, run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "nulladrift-push-"));
  dirs.push(root);
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { wire: { command: process.execPath, args: [SERVER] } } }), "utf8");

  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const savedHome = process.env["HOME"];
  process.env["HOME"] = join(root, "home");
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run(root);
  } finally {
    process.env["HOME"] = savedHome;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const push = (root: string) =>
  runPush({ projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: 20_000, allowUnreachable: false, format: "human", apiUrl: origin, token: "ndft_test", project: "web", provenance: false });

/** What push wrote to stdout, colour removed, and its exit code. */
async function printed(): Promise<{ text: string; code: number }> {
  const chunks: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (chunks.push(String(chunk)), true));
  try {
    const code = await inActions({ GITHUB_ACTIONS: undefined, NULLADRIFT_ID_TOKEN: undefined }, push);
    // eslint-disable-next-line no-control-regex -- colour codes start with ESC, which is what is being removed
    return { text: chunks.join("").replace(/\x1b\[[0-9;]*m/g, ""), code };
  } finally {
    write.mockRestore();
  }
}

describe("a project outside the plan", () => {
  it("says the verdict is not enforced, and labels the reasons note and would block", async () => {
    answer = answerWith(0, [OUTSIDE, BLOCKING]);
    const { text, code } = await printed();
    expect(code).toBe(EXIT_CLEAN);
    expect(text).toContain("! blocked, not enforced · web");
    expect(text).toMatch(/^ {2}note outside_plan {2}web is outside the free plan/m);
    expect(text).toMatch(/^ {2}would block blocking_severity {2}description changed/m);
    expect(text).not.toMatch(/^ {2}blocked /m);
  });

  it("still says blocked for a project inside it", async () => {
    answer = answerWith(1, [BLOCKING]);
    const { text, code } = await printed();
    expect(code).toBe(EXIT_DRIFT);
    expect(text).toContain("✗ blocked · web");
    expect(text).toMatch(/^ {2}blocked blocking_severity {2}description changed/m);
    expect(text).not.toContain("not enforced");
  });
});
