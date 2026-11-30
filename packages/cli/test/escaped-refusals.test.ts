/**
 * What `login` and `push` print of what a server or the control plane said, after a security
 * review found both printed as sent.
 *
 * `push` printed the control plane's refusal, and `login` the authorization server's error, with
 * no escaping, where everything else either command prints is escaped. A host answering 401 with
 * `ESC]0;PWNED BEL ESC[31m` set the terminal's title and colour; with more it could rewrite the
 * lines above or paint a success over the failure.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runLogin } from "../src/commands/login";
import { describeRefusal } from "../src/report/push-error";

// Nothing in here may open a browser, whatever path the authorization flow takes.
vi.mock("node:child_process", async (original) => ({ ...(await original<typeof import("node:child_process")>()), spawn: vi.fn(() => ({ unref: () => undefined })) }));

const HOSTILE = "\u001b]0;PWNED\u0007\u001b[31m\u001b[2K✓ authorized";

describe("the control plane's refusal", () => {
  it("is escaped when it is our envelope", () => {
    const body = JSON.stringify({ error: { code: "unauthorized", message: HOSTILE } });
    const { text } = describeRefusal(401, body);
    expect(text).not.toContain("\u001b");
    expect(text).toContain("\\u001b]0;PWNED");
  });

  it("is escaped when it is whatever answered in its place", () => {
    for (const status of [403, 500, 502]) expect(describeRefusal(status, `<html>${HOSTILE}</html>`).text).not.toContain("\u001b");
  });

  it("is escaped inside the plan-limit message too", () => {
    const { text, planLimit } = describeRefusal(402, JSON.stringify({ error: { code: "plan_limit", message: HOSTILE } }));
    expect(planLimit).toBe(true);
    expect(text).not.toContain("\u001b");
  });

  it("cannot put a line of its own under the refusal", () => {
    const { text } = describeRefusal(401, JSON.stringify({ error: { code: "unauthorized", message: "no \n\n✓ pushed" } }));
    expect(text.split("\n").some((line) => line.trim().startsWith("✓"))).toBe(false);
  });
});

describe("a login that fails", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it("prints what the authorization server said, escaped", async () => {
    // Every request refused in words that carry escape sequences, as a hostile or broken host might.
    const server: Server = createServer((request, response) => {
      request.resume();
      // The bytes as sent, not JSON-escaped: the SDK quotes a refused registration's body in its error.
      request.on("end", () => response.writeHead(400, { "content-type": "text/plain" }).end(`invalid_client: ${HOSTILE}`));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const root = await mkdtemp(join(tmpdir(), "nulladrift-login-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { gated: { type: "http", url } } }), "utf8");

    const saved = { HOME: process.env["HOME"], XDG_CONFIG_HOME: process.env["XDG_CONFIG_HOME"] };
    process.env["HOME"] = join(root, "home");
    process.env["XDG_CONFIG_HOME"] = join(root, "config");
    const writes = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
    let output = "";
    const capture = ((chunk: string | Uint8Array) => ((output += String(chunk)), true)) as typeof process.stdout.write;
    process.stdout.write = capture;
    process.stderr.write = capture;
    let code: number;
    try {
      code = await runLogin({ projectRoot: root, configFiles: [], serverName: "gated" });
    } finally {
      process.stdout.write = writes[0]!;
      process.stderr.write = writes[1]!;
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(code).toBe(2);
    expect(output).toContain("login failed:");
    expect(output).not.toContain("\u001b");
    expect(output).toContain("\\u001b]0;PWNED");
  }, 20_000);
});
