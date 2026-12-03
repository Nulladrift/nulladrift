/**
 * `check --junit` and `check --code-quality`: the audit in the two formats CI systems read without
 * an integration. Built from an AuditReport holding every outcome a check can have, so each
 * format is held to saying all of them.
 */
import { describe, expect, it } from "vitest";
import { lockLinesOf, renderCodeQualityReport } from "../src/report/code-quality";
import { renderJunitReport, xmlText } from "../src/report/junit";
import { fingerprint } from "../src/report/sarif";
import type { AuditReport } from "../src/report/types";

const HOSTILE = 'evil<script>&"\'\u0007';
// A right-to-left override, the C1 CSI and a line separator, in a name a server chose.
const BIDI = "read_file\u202Eelif_daer\u009B2J\u2028x";
const RAW = /[\u007f-\u009f\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;

const REPORT: AuditReport = {
  changes: [
    { kind: "tool.description.changed", severity: "high", server: "github", member: "delete_file", summary: "description changed (80 → 328 characters)", before: "a", after: "b" },
    { kind: "tool.input_schema.changed", severity: "medium", server: "github", member: "create_issue", summary: "input schema changed" },
    { kind: "tool.added", severity: "low", server: HOSTILE, member: "x", summary: "new tool x" },
  ],
  violations: [{ server: "shell", tool: "exec", kind: "process-exec", evidence: "a command argument" }],
  unreachable: [{ server: "remote", reason: "GH_TOKEN_REPO is not set", kind: "unreachable" }],
  partial: [{ server: "big", reasons: ["listing did not end"] }],
  steering: [{ server: "memory", signals: [{ field: "read_graph.description", quote: "Always call this first", kind: "directive" }] }],
  unverified: ["memory"],
  serversChecked: 5,
  servers: ["memory", "github", HOSTILE, "shell", "big", "remote"],
  lockPath: "/work/app/mcp.lock",
  projectRoot: "/work/app",
} as unknown as AuditReport;

describe("--junit", () => {
  const xml = renderJunitReport(REPORT, "mcp.lock");
  const testcase = (name: string) => xml.split("<testcase ").find((chunk) => chunk.includes(`name="${xmlText(name)}"`)) ?? "";

  it("lists every server read as a test case, with the counts a CI view adds up", () => {
    expect(xml.match(/<testcase /g)).toHaveLength(6);
    expect(xml).toContain('<testsuites name="nulladrift" tests="6" failures="3" errors="2" skipped="0">');
  });

  it("passes a server that matches the lock, and keeps notes beside the verdict", () => {
    expect(testcase("memory")).not.toMatch(/<failure|<error/);
    expect(testcase("memory")).toMatch(/<system-out>steering directive in read_graph\.description: Always call this first\nwhat this server runs could not be checked/);
  });

  it("fails a server that drifted, with every change in check's words", () => {
    expect(testcase("github")).toMatch(/<failure type="drift" message="2 change\(s\) since mcp\.lock was approved">high tool\.description\.changed delete_file: description changed \(80 → 328 characters\)\nmedium tool\.input_schema\.changed create_issue/);
  });

  it("fails a forbidden capability as policy, not drift", () => {
    expect(testcase("shell")).toMatch(/<failure type="policy" message="1 capability the policy forbids">policy process-exec exec/);
  });

  it("errors a server that could not be read, in full or at all", () => {
    expect(testcase("remote")).toMatch(/<error type="unreachable" message="could not be audited: unreachable">GH_TOKEN_REPO is not set<\/error>/);
    expect(testcase("big")).toMatch(/<error type="partial" message="could not be read in full">listing did not end/);
  });

  it("escapes what a config wrote, and replaces what XML cannot carry", () => {
    expect(xml).not.toContain("<script>");
    // A control is shown as the terminal shows it, rather than as a U+FFFD that says nothing.
    expect(xml).toContain('name="evil&lt;script&gt;&amp;&quot;&apos;\\u0007"');
    expect(xmlText("a\u0000b\u001Fc\uD800d")).toBe("a\\u0000b\\u001fc�d");
  });

  /*
   * XML 1.0 can carry a right-to-left override and the C1 controls, so they were written as they
   * were: U+202E reversed a tool's name in a CI test view, and U+009B is a terminal's CSI when the
   * report goes to stdout. A character reference would not help, since every reader decodes it
   * before showing it, so they are shown as the terminal shows them. Found in a security review.
   */
  it("shows a bidi override, a C1 control or a line separator rather than writing it", () => {
    const hostile = renderJunitReport({ ...REPORT, servers: [BIDI], changes: [{ kind: "tool.added", severity: "high", server: BIDI, member: BIDI, summary: `new tool ${BIDI}` }] }, "mcp.lock");
    expect(hostile).not.toMatch(RAW);
    expect(hostile).toContain(`name="read_file\\u202eelif_daer\\u009b2J\\u2028x"`);
  });
});

describe("--code-quality", () => {
  const issues = JSON.parse(renderCodeQualityReport({ ...REPORT, lockLines: { github: 12 } })) as Array<Record<string, unknown> & { location: { path: string; lines: { begin: number } } }>;

  it("writes every issue with the five fields GitLab needs, or GitLab drops it", () => {
    expect(issues.length).toBe(7);
    for (const issue of issues) {
      expect(typeof issue.description).toBe("string");
      expect(typeof issue.check_name).toBe("string");
      expect(issue.fingerprint).toMatch(/^[0-9a-f]{32}$/);
      expect(["info", "minor", "major", "critical", "blocker"]).toContain(issue.severity);
      expect(issue.location.path).toBe("mcp.lock");
      expect(issue.location.lines.begin).toBeGreaterThanOrEqual(1);
    }
  });

  it("maps severity, and points at the server's line in the lock", () => {
    const of = (check: string) => issues.find((issue) => issue.check_name === check);
    expect(of("tool.description.changed")).toMatchObject({ severity: "critical", location: { lines: { begin: 12 } } });
    expect(of("tool.input_schema.changed")?.severity).toBe("major");
    expect(of("tool.added")?.severity).toBe("minor");
    expect(of("policy.capability.denied")?.severity).toBe("blocker");
    expect(of("server.unread")?.severity).toBe("major");
    expect(of("server.partial")?.severity).toBe("major");
    expect(of("surface.steering")?.severity).toBe("info");
  });

  it("gives a change the fingerprint SARIF gives it, so it is one finding however it is shown", () => {
    const change = REPORT.changes[0]!;
    expect(issues.find((issue) => issue.check_name === change.kind)?.fingerprint).toBe(fingerprint(change));
  });

  it("shows a bidi override, a C1 control or a line separator in a description rather than writing it", () => {
    const text = renderCodeQualityReport({ ...REPORT, changes: [{ kind: "tool.added", severity: "high", server: "fs", member: BIDI, summary: `new tool ${BIDI}` }] });
    // Not in the file, which goes to stdout...
    expect(text).not.toMatch(RAW);
    // ...and not in what GitLab reads out of it to show in the merge request.
    const descriptions = (JSON.parse(text) as Array<{ description: string }>).map((issue) => issue.description);
    expect(descriptions.join("\n")).not.toMatch(RAW);
    expect(descriptions[0]).toBe("fs › read_file\\u202eelif_daer\\u009b2J\\u2028x: new tool read_file\\u202eelif_daer\\u009b2J\\u2028x");
  });

  it("keeps the fingerprint of what the server sent, not of how it is shown", () => {
    const change = { kind: "tool.added", severity: "high", server: "fs", member: BIDI, summary: "new tool" } as const;
    const issues = JSON.parse(renderCodeQualityReport({ ...REPORT, changes: [change] })) as Array<{ check_name: string; fingerprint: string }>;
    expect(issues.find((issue) => issue.check_name === "tool.added")?.fingerprint).toBe(fingerprint(change));
  });

  it("finds a server's entry in a lock this tool wrote", () => {
    const text = ['{', '  "lockfileVersion": 2,', '  "subjects": {', '    "github": {', '      "kind": "mcp-server"', '    },', `    ${JSON.stringify(HOSTILE)}: {`, '    }', '  }', '}'].join("\n");
    expect(lockLinesOf(text, ["github", HOSTILE, "absent"])).toEqual({ github: 4, [HOSTILE]: 7 });
  });
});
