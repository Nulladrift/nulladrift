/**
 * A server `push` could not audit goes with how it is reached and why, so the control plane can
 * match one somebody accepted there: in that project, reached the same way, not audited for the same
 * reason. What the control plane answers it accepts is said by name, with who and until when, in
 * place of the "not read" line; anything it does not name is said as before.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runPush } from "../src/commands/push";
import { EXIT_CLEAN, EXIT_INCOMPLETE } from "../src/lib/exit";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));

let server: Server;
let origin = "";
const received: string[] = [];
const dirs: string[] = [];
let answer: Record<string, unknown> = {};

const answerWith = (exitCode: number, extra: Record<string, unknown> = {}) => ({
  readingId: "0123456789abcdef",
  verdict: "clean",
  exitCode,
  changes: [],
  decision: { blocked: false, reasons: [] },
  url: `${origin}/r/1`,
  ...extra,
});

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      received.push(body);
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

/** Needs a value only an editor can supply, so it is never run: not audited, with its transport as written. */
const gh = (args: string[]) => ({ command: "npx", args, env: { GH_TOKEN: "${input:ghToken}" } });

/** Push a project with one real server beside `others`, outside any CI, and return what it printed and sent. */
async function pushed(others: Record<string, unknown>): Promise<{ code: number; stderr: string; body: Record<string, unknown> }> {
  const root = await mkdtemp(join(tmpdir(), "nulladrift-push-accepted-"));
  dirs.push(root);
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { wire: { command: process.execPath, args: [SERVER] }, ...others } }), "utf8");
  const saved = { home: process.env["HOME"], actions: process.env["GITHUB_ACTIONS"], token: process.env["NULLADRIFT_ID_TOKEN"] };
  process.env["HOME"] = join(root, "home");
  delete process.env["GITHUB_ACTIONS"];
  delete process.env["NULLADRIFT_ID_TOKEN"];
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
      provenance: false,
    });
    // eslint-disable-next-line no-control-regex -- colour codes start with ESC, which is what is being removed
    return { code, stderr: errors.join("").replace(/\x1b\[[0-9;]*m/g, ""), body: JSON.parse(received.at(-1) ?? "{}") as Record<string, unknown> };
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.env["HOME"] = saved.home;
    if (saved.actions === undefined) delete process.env["GITHUB_ACTIONS"];
    else process.env["GITHUB_ACTIONS"] = saved.actions;
    if (saved.token === undefined) delete process.env["NULLADRIFT_ID_TOKEN"];
    else process.env["NULLADRIFT_ID_TOKEN"] = saved.token;
  }
}

describe("a server push could not audit", () => {
  it(
    "is sent with why and how it is reached, as mcp.lock would agree to it, credentials left out",
    async () => {
      answer = answerWith(2);
      const { code, body } = await pushed({ gh: gh(["-y", "@acme/gh-mcp@1.2.0", "--token=ghp_0123456789abcdefghijABCDEFGHIJ012345"]) });
      expect(code).toBe(EXIT_INCOMPLETE);
      const [entry] = body["unreachable"] as Array<Record<string, unknown>>;
      expect(entry).toMatchObject({ server: "gh", cause: "unreachable", transport: { type: "stdio", command: "npx", envKeys: ["GH_TOKEN"] } });
      expect(JSON.stringify(entry)).not.toContain("ghp_0123456789");
    },
    60_000,
  );

  it(
    "is sent without a transport too long for the control plane, rather than costing the reading",
    async () => {
      answer = answerWith(2);
      const { body } = await pushed({ gh: gh(["-y", "@acme/gh-mcp@1.2.0", "x".repeat(9_000)]) });
      const [entry] = body["unreachable"] as Array<Record<string, unknown>>;
      expect(entry).toMatchObject({ server: "gh", cause: "unreachable" });
      expect(entry).not.toHaveProperty("transport");
    },
    60_000,
  );

  it(
    "is named as accepted, with who and until when, when the control plane says it accepts it",
    async () => {
      answer = answerWith(0, { accepted: [{ server: "gh", cause: "unreachable", until: "2027-03-09T23:59:59.000Z", grantedBy: "lead@example.com" }] });
      const { code, stderr } = await pushed({ gh: gh(["-y", "@acme/gh-mcp@1.2.0"]), other: gh(["-y", "@acme/other-mcp@1.0.0"]) });
      expect(code).toBe(EXIT_CLEAN);
      expect(stderr).toContain("accepted: gh was not audited (unreachable), which the control plane accepts by lead@example.com until 2027-03-09.");
      // The one it did not name is said as before, and the accepted one is not said twice.
      expect(stderr).toContain("not read: other could not be reached");
      expect(stderr).not.toContain("not read: gh");
    },
    60_000,
  );

  it(
    "is said as before against a control plane that names no acceptances",
    async () => {
      answer = answerWith(2);
      const { stderr } = await pushed({ gh: gh(["-y", "@acme/gh-mcp@1.2.0"]) });
      expect(stderr).toContain("not read: gh could not be reached");
      expect(stderr).not.toContain("accepted:");
    },
    60_000,
  );
});
