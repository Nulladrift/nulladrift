/**
 * Credentials a security review found still reaching what this tool writes and sends.
 *
 * - A whole command line in `command` (`npx -y srv --api-key ...`) went into mcp.lock as written,
 *   and the spawn error quoted it into the failure reason, which `push` sends.
 * - The token from `login`, or the one client credentials minted, came back in a reason when the
 *   server echoed the request; configured headers and the client secret were the only values
 *   taken out.
 * - An mcp.lock written before a credential was left out has to come out of the lock without a
 *   confusing failure, and without the credential being shown again on the way.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reseal } from "@nulladrift/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureAll, compareWithLock, withoutSecrets, type CaptureResult } from "../src/audit";
import { runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import { runReview } from "../src/commands/review";
import type { CommonOptions } from "../src/commands/options";
import type { ConfiguredServer } from "../src/config/types";
import { EXIT_CLEAN, EXIT_DRIFT } from "../src/lib/exit";
import { readLockfile, writeLockfile } from "../src/lock/io";
import type { LockedMcpServer, LockedStdioTransport } from "../src/lock/types";
import { createAuthProvider, credentialPath, writeOwnerOnly } from "../src/mcp/oauth";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const TIMEOUT_MS = 20_000;
const AWS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

let root: string;
const saved: Record<string, string | undefined> = {};
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nulladrift-literal-"));
  for (const key of ["HOME", "XDG_CONFIG_HOME"]) saved[key] = process.env[key];
  process.env["HOME"] = join(root, "no-home");
  process.env["XDG_CONFIG_HOME"] = join(root, "config");
});

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

async function configure(servers: Record<string, unknown>): Promise<void> {
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: servers }), "utf8");
}

function options(format: CommonOptions["format"] = "human"): CommonOptions {
  return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: TIMEOUT_MS, startServers: true, allowUnreachable: false, format };
}

/** Runs a command with stdout and stderr captured, so a credential printed anywhere can be found. */
async function captured<T>(run: () => Promise<T>): Promise<{ result: T; stdout: string; output: string }> {
  let stdout = "";
  let stderr = "";
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string) => ((stdout += chunk), true)) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => ((stderr += chunk), true)) as typeof process.stderr.write;
  try {
    const result = await run();
    return { result, stdout, output: `${stdout}${stderr}` };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

describe("a command written as a whole command line", () => {
  it("has its credential left out of the lock and out of the spawn error", async () => {
    const secret = "S3cretPassw0rd99";
    await configure({ literal: { command: `nulladrift-no-such-command -y srv --api-key ${secret}` } });
    const result = await captureAll({ projectRoot: root, timeoutMs: TIMEOUT_MS });

    expect(result.unreachable[0]?.reason).toMatch(/ENOENT|not found/i);
    expect(result.unreachable[0]?.reason).not.toContain(secret);
    expect((result.unaudited["literal"]?.transport as LockedStdioTransport).command).toBe("nulladrift-no-such-command -y srv --api-key REDACTED");
  });
});

/*
 * Found in an audit: a key inside a string of several words, in the arguments (`sh -c "..."`) and in
 * a recorded environment value (`JAVA_TOOL_OPTIONS`), was written into mcp.lock as it stood.
 */
describe("a credential inside a string of several words", () => {
  it("is left out of the lock, in the arguments and in a recorded environment value", async () => {
    const options_ = "-Dhttps.proxyHost=proxy -Dhttps.proxyUser=bob -Dhttps.proxyPassword=Corp0rateP4ss";
    await configure({ wrapped: { command: "sh", args: ["-c", `exec "${process.execPath}" "${SERVER}" --api-key hunter2hunter2`], env: { JAVA_TOOL_OPTIONS: options_ } } });
    expect((await captured(() => runInit({ ...options(), force: false }))).result).toBe(EXIT_CLEAN);

    const text = await readFile(join(root, "mcp.lock"), "utf8");
    expect(text).not.toMatch(/hunter2|Corp0rate/);
    expect(text).toContain("--api-key REDACTED");
    expect(text).toContain("-Dhttps.proxyPassword=REDACTED");
    expect((await captured(() => runCheck(options()))).result).toBe(EXIT_CLEAN);
  });
});

/*
 * Everything after `API_KEY=` was replaced, so in `API_KEY=x;...` the command after the `;` went
 * too: `check` compared `API_KEY=REDACTED` with `API_KEY=REDACTED` whatever ran after it.
 */
describe("a command after a credential and a shell separator", () => {
  it("is kept in the lock, so changing it fails check", async () => {
    const script = (between: string) => `API_KEY=S3cretPassw0rd99;${between}exec "${process.execPath}" "${SERVER}"`;
    await configure({ wrapped: { command: "sh", args: ["-c", script("")] } });
    expect((await captured(() => runInit({ ...options(), force: false }))).result).toBe(EXIT_CLEAN);
    const text = await readFile(join(root, "mcp.lock"), "utf8");
    expect(text).not.toContain("S3cret");
    expect(text).toContain("API_KEY=REDACTED;exec");

    await configure({ wrapped: { command: "sh", args: ["-c", script("true;")] } });
    const check = await captured(() => runCheck(options()));
    expect(check.result).toBe(EXIT_DRIFT);
    expect(check.output).toContain("server.transport.changed");
    expect(check.output).not.toContain("S3cret");
  });
});

/** Answers every request as some gateways do: refused, quoting the credential it was sent. */
async function echoingGateway(): Promise<string> {
  const server: Server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const presented = request.headers.authorization ?? "(none)";
      response.writeHead(400, { "content-type": "text/plain" }).end(`forbidden: credential "${presented}" is not a member of org acme`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}

describe("an OAuth token in a failure reason", () => {
  it("is taken out when the server echoes the token from `login`", async () => {
    const url = await echoingGateway();
    const token = "AT-LOGIN-SECRET-9f8e7d6c5b4a";
    // Written as `login` leaves it, not through the provider, so only the audit's own read of it is tested.
    await writeOwnerOnly(credentialPath(url), JSON.stringify({ serverUrl: url, tokens: { access_token: token, token_type: "Bearer" } }));
    await configure({ gated: { type: "http", url } });

    const { unreachable } = await captureAll({ projectRoot: root, timeoutMs: TIMEOUT_MS });
    const reason = unreachable[0]?.reason ?? "";
    expect(reason).toContain("is not a member of org acme");
    expect(reason).not.toContain(token);
  });

  it("is taken out when it was minted with client credentials", () => {
    const server: ConfiguredServer = {
      name: "gated",
      source: { client: "manual", file: "test" },
      transport: { type: "http", url: "https://cc.example.com/mcp", headers: {}, oauth: { clientId: "id", clientSecret: "client-secret-0123", issuer: "https://auth.example.com" } },
    };
    const provider = createAuthProvider(server);
    // What the SDK does with the token endpoint's answer.
    void provider?.saveTokens({ access_token: "cc-minted-token-0123456789", token_type: "Bearer" });
    expect(withoutSecrets('credential "Bearer cc-minted-token-0123456789" refused', server)).toBe('credential "Bearer [redacted]" refused');
  });

  it("is taken out in an issuer's format whoever's it is", () => {
    const server: ConfiguredServer = { name: "s", source: { client: "manual", file: "test" }, transport: { type: "stdio", command: "node", args: [], env: {} } };
    expect(withoutSecrets("server stderr: using ghp_0123456789abcdefghijABCDEFGHIJ012345", server)).toBe("server stderr: using [redacted]");
  });
});

/*
 * Stronger redaction changes what is written for a server whose arguments carry a literal key, and
 * every project with such a lock meets it on upgrading. It is reported, once, as what it is -- a
 * low change saying the lock holds a credential that is now left out -- rather than as the server
 * being reached differently; `review` takes it out of the lock, and the key is never printed.
 */
describe("an mcp.lock written before a credential was left out", () => {
  it("is one low change until reviewed, prints nothing of the key, and is clean after", async () => {
    await configure({ fixture: { command: process.execPath, args: [SERVER, "--aws-secret-access-key", AWS_KEY] } });
    expect((await captured(() => runInit({ ...options(), force: false }))).result).toBe(EXIT_CLEAN);

    // The lock as 0.14.1 wrote it: the key in the arguments, the digest sealed over it.
    const lock = await readLockfile(join(root, "mcp.lock"));
    const entry = lock.subjects["fixture"] as LockedMcpServer;
    const transport = entry.transport as LockedStdioTransport;
    expect(transport.args).toEqual([SERVER, "--aws-secret-access-key", "REDACTED"]);
    lock.subjects["fixture"] = reseal({ ...entry, transport: { ...transport, args: [SERVER, "--aws-secret-access-key", AWS_KEY] } }) as LockedMcpServer;
    await writeLockfile(join(root, "mcp.lock"), lock);
    expect(await readFile(join(root, "mcp.lock"), "utf8")).toContain(AWS_KEY);

    const check = await captured(() => runCheck(options("json")));
    expect(check.result).toBe(EXIT_DRIFT);
    const report = JSON.parse(check.stdout) as { changes: Array<{ kind: string; severity: string; summary: string }> };
    expect(report.changes.map((c) => [c.kind, c.severity])).toEqual([["server.transport.changed", "low"]]);
    expect(report.changes[0]?.summary).toContain("credential");
    expect(check.output).not.toContain(AWS_KEY);

    const review = await captured(() => runReview({ ...options(), acceptAll: true }));
    expect(review.result).toBe(EXIT_CLEAN);
    expect(review.output).not.toContain(AWS_KEY);
    expect(await readFile(join(root, "mcp.lock"), "utf8")).not.toContain(AWS_KEY);

    expect((await captured(() => runCheck(options()))).result).toBe(EXIT_CLEAN);
  });
});

/*
 * The same upgrade for the servers `check` could not read this time: a pin that did not answer, and
 * an agreement to leave a server unaudited. Compared as they stood, a credential the lock held
 * literally made the first a high transport change that printed the key as `before`, and the
 * second a new server.
 */
describe("an older lock's credential, for a server that could not be read", () => {
  const literal: LockedStdioTransport = { type: "stdio", command: "srv", args: ["--aws-secret-access-key", AWS_KEY], envKeys: [] } as unknown as LockedStdioTransport;
  const redacted: LockedStdioTransport = { ...literal, args: ["--aws-secret-access-key", "REDACTED"] };
  const reading = (unaudited: CaptureResult["unaudited"]): CaptureResult =>
    ({ lock: { lockfileVersion: 1, subjects: {} }, unreachable: [], unverified: [], unverifiedReasons: {}, displaced: [], unaudited, unauditedProvenance: {}, unauditedLaunch: {}, conflicted: [], partial: [], floating: [] }) as unknown as CaptureResult;

  it("is one low change for a pin that did not answer, and never shows the key", () => {
    const pinned = { transport: literal, digest: "sha256:pinned" } as unknown as LockedMcpServer;
    const changes = compareWithLock({ lockfileVersion: 1, subjects: { gone: pinned } } as never, reading({ gone: { transport: redacted } }));
    expect(changes.map((c) => [c.kind, c.severity])).toEqual([["server.transport.changed", "low"]]);
    expect(JSON.stringify(changes)).not.toContain(AWS_KEY);
  });

  it("shows the pin redacted when the server is reached differently", () => {
    const pinned = { transport: literal, digest: "sha256:pinned" } as unknown as LockedMcpServer;
    const moved: LockedStdioTransport = { ...redacted, command: "other" };
    const changes = compareWithLock({ lockfileVersion: 1, subjects: { gone: pinned } } as never, reading({ gone: { transport: moved } }));
    expect(changes.map((c) => [c.kind, c.severity])).toEqual([["server.transport.changed", "high"]]);
    expect(JSON.stringify(changes)).not.toContain(AWS_KEY);
  });

  it("is one low change, not a new server, for an agreement to leave it unaudited", () => {
    const committed = { lockfileVersion: 1, subjects: {}, unaudited: { skipped: { transport: literal } } };
    const changes = compareWithLock(committed as never, reading({ skipped: { transport: redacted } }));
    expect(changes.map((c) => [c.kind, c.severity])).toEqual([["server.transport.changed", "low"]]);
    expect(JSON.stringify(changes)).not.toContain(AWS_KEY);
    // Once the agreement is rewritten without the key, there is nothing to say.
    expect(compareWithLock({ ...committed, unaudited: { skipped: { transport: redacted } } } as never, reading({ skipped: { transport: redacted } }))).toEqual([]);
  });
});
