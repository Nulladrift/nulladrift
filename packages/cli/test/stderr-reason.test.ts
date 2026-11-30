/**
 * A server's stderr, on its way into a failure reason.
 *
 * A reason is printed, posted in the pull request comment and written into `--json` and SARIF.
 * Only `push` cut the server's stderr out of it, "because stderr is where a server prints its
 * tokens and paths". A server that printed its arguments as it failed put an
 * `--aws-secret-access-key` value into a pull request comment. Found in a security review. The
 * lines are now redacted, escaped and bounded before they are joined to anything.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { captureAll } from "../src/audit";
import { EXIT_INCOMPLETE } from "../src/lib/exit";
import { STDERR_LINE_CHARS, stderrForReason } from "../src/mcp/connect";
import { renderJsonReport } from "../src/report/json";
import { renderMarkdownReport } from "../src/report/markdown";
import { renderSarifReport } from "../src/report/sarif";
import type { AuditReport } from "../src/report/types";

const SERVER = fileURLToPath(new URL("./fixtures/servers/stderr-server.mjs", import.meta.url));
const SECRETS = ["Zx9Qk2Lm8Np4Rt6Vw1Yb3Cd5Fg7Hj0Ks", "plainsecretvalue123", "ghp_0123456789abcdefghijABCDEFGHIJ012345"];
// eslint-disable-next-line no-control-regex -- the control characters are what is being looked for
const RAW_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function failureReason(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "nulladrift-stderr-"));
  dirs.push(root);
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { chatty: { command: process.execPath, args: [SERVER] } } }), "utf8");
  const result = await captureAll({ projectRoot: root, timeoutMs: 10_000, provenance: false });
  expect(result.unreachable).toHaveLength(1);
  return result.unreachable[0]!.reason;
}

describe("a failing server's stderr", () => {
  it("still explains the failure", async () => {
    const reason = await failureReason();
    expect(reason).toContain("server stderr:");
    expect(reason).toContain("authentication failed");
  });

  it("has credentials the lock's redaction recognises taken out", async () => {
    const reason = await failureReason();
    for (const secret of SECRETS) expect(reason).not.toContain(secret);
    expect(reason).toContain("REDACTED");
  });

  it("has every control and bidi character escaped, line breaks between lines aside", async () => {
    const stderr = (await failureReason()).split("\n  server stderr: ")[1] ?? "";
    for (const line of stderr.split("\n  ")) expect(line).not.toMatch(RAW_CONTROL);
    expect(stderr).toContain("\\u001b]0;PWNED");
  });

  it("keeps each line to a bounded length", async () => {
    const stderr = (await failureReason()).split("\n  server stderr: ")[1] ?? "";
    for (const line of stderr.split("\n  ")) expect(line.length).toBeLessThanOrEqual(STDERR_LINE_CHARS + 40);
  });

  it("reaches none of the pull request comment, --json or SARIF with any of that in it", async () => {
    const report: AuditReport = { changes: [], unreachable: [{ server: "chatty", reason: await failureReason(), kind: "unreachable" }], serversChecked: 0, lockPath: "mcp.lock" };
    for (const output of [renderMarkdownReport(report) ?? "", renderJsonReport(report, EXIT_INCOMPLETE), renderSarifReport(report)]) {
      for (const secret of SECRETS) expect(output).not.toContain(secret);
      expect(output).not.toContain("\u001b");
      expect(output).not.toContain("\u202e");
    }
  });
});

describe("stderrForReason", () => {
  it("leaves an ordinary diagnostic as it was", () => {
    expect(stderrForReason("Error: Cannot find module '/srv/dist/index.js'")).toEqual(["Error: Cannot find module '/srv/dist/index.js'"]);
  });

  it("redacts a credential header and a password in a URL", () => {
    const [header, url] = stderrForReason("Authorization: Bearer abc.def.ghi-error-token \n error connecting to postgres://app:hunter2hunter2@db:5432/app");
    expect(header).toBe("Authorization: REDACTED");
    expect(url).not.toContain("hunter2hunter2");
  });
});
