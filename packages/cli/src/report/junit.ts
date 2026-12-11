/**
 * `check --junit`: the audit as a JUnit XML report.
 *
 * Every CI system shows JUnit results in its own UI, with no integration to write: GitLab in the
 * merge request, CircleCI and Buildkite in their test tabs, Jenkins through its JUnit step, Azure
 * Pipelines through PublishTestResults. So each server is a test case: it passes when it matches
 * the lock, fails when it drifted or breaks a policy rule, and errors when it could not be read,
 * which are the three outcomes the exit code already tells apart.
 *
 * Everything in the report that came from a config (server names, tool names, the summaries that
 * quote them) is a pull request's to write, so it is escaped, and characters XML 1.0 cannot carry
 * at all are replaced rather than passed to a parser that would reject the whole file.
 */
import { visibleControls } from "../lib/ui";
import { AUDIT_FAILURE_LABEL, type AuditReport } from "./types";
import { advisoryLine, releaseSpec } from "./advisories";

/**
 * XML-escaped, with controls and invisible characters shown as the terminal shows them, and what
 * XML 1.0 forbids besides (lone surrogates, U+FFFE/F) replaced.
 *
 * Shown, rather than written as character references: every reader decodes `&#x202E;` before a
 * test view displays it, so a reference would keep only the file clean. Neither was done, and a
 * right-to-left override or a C1 CSI (U+009B) in a tool name reached stdout and the CI's test view
 * as it was. Found in a security review. A C0 control is shown the same way, where it used to
 * become U+FFFD, which said that something was there but not what.
 */
export function xmlText(value: string): string {
  return visibleControls(value, { multiline: true })
    .replace(/[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu, "�")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

interface Case {
  name: string;
  failure?: { type: string; message: string; body: string };
  error?: { type: string; message: string; body: string };
  notes: string[];
}

export function renderJunitReport(report: AuditReport, lockFile = "mcp.lock"): string {
  const cases = new Map<string, Case>();
  const at = (name: string): Case => {
    let found = cases.get(name);
    if (!found) {
      found = { name, notes: [] };
      cases.set(name, found);
    }
    return found;
  };
  for (const name of report.servers ?? []) at(name);

  const byServer = new Map<string, string[]>();
  const add = (server: string, line: string) => byServer.set(server, [...(byServer.get(server) ?? []), line]);
  for (const change of report.changes) add(change.server, `${change.severity} ${change.kind}${change.member ? ` ${change.member}` : ""}: ${change.summary}`);
  for (const violation of report.violations ?? []) add(violation.server, `policy ${violation.kind} ${violation.tool}: not permitted here (${violation.evidence})`);
  // An advisory the lock's policy fails on fails its server's case; any other is a note, below.
  const advisories = report.advisories?.found ?? [];
  for (const advisory of advisories.filter((entry) => entry.fails)) add(advisory.server, `advisory ${releaseSpec(advisory)}: ${advisoryLine(advisory)}`);
  for (const [server, lines] of byServer) {
    const changes = report.changes.filter((change) => change.server === server).length;
    const violations = (report.violations ?? []).filter((violation) => violation.server === server).length;
    const failing = advisories.filter((advisory) => advisory.fails && advisory.server === server).length;
    const parts = [
      changes > 0 ? `${changes} change(s) since mcp.lock was approved` : "",
      violations > 0 ? `${violations} capability the policy forbids` : "",
      failing > 0 ? `${failing} known advisory(ies) at or above policy.advisories.failOn` : "",
    ].filter(Boolean);
    at(server).failure = { type: changes > 0 ? "drift" : violations > 0 ? "policy" : "advisory", message: parts.join("; "), body: lines.join("\n") };
  }

  for (const failure of report.unreachable) {
    at(failure.server).error = { type: failure.kind, message: `could not be audited: ${AUDIT_FAILURE_LABEL[failure.kind]}`, body: failure.reason };
  }
  for (const entry of report.partial ?? []) {
    const target = at(entry.server);
    target.error ??= { type: "partial", message: "could not be read in full", body: entry.reasons.join("\n") };
  }
  // Reported beside the verdict, never part of it: notes, not failures.
  for (const { server, signals } of report.steering ?? []) {
    for (const signal of signals) at(server).notes.push(`steering ${signal.kind} in ${signal.field}: ${signal.quote}`);
  }
  for (const server of report.unverified ?? []) at(server).notes.push("what this server runs could not be checked on this run");
  for (const advisory of advisories.filter((entry) => !entry.fails)) at(advisory.server).notes.push(`advisory ${releaseSpec(advisory)}: ${advisoryLine(advisory)}`);

  const all = [...cases.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const failures = all.filter((entry) => entry.failure && !entry.error).length;
  const errors = all.filter((entry) => entry.error).length;
  const counts = `tests="${all.length}" failures="${failures}" errors="${errors}" skipped="0"`;
  const suite = xmlText(`nulladrift check: ${lockFile}`);

  const body = all.map((entry) => {
    const open = `    <testcase classname="${xmlText(lockFile)}" name="${xmlText(entry.name)}" file="${xmlText(lockFile)}"`;
    const inner: string[] = [];
    // An error wins: a server that could not be read cannot be said to have drifted or not.
    const outcome = entry.error ? { tag: "error", ...entry.error } : entry.failure ? { tag: "failure", ...entry.failure } : undefined;
    if (outcome) inner.push(`      <${outcome.tag} type="${xmlText(outcome.type)}" message="${xmlText(outcome.message)}">${xmlText(outcome.body)}</${outcome.tag}>`);
    if (entry.notes.length > 0) inner.push(`      <system-out>${xmlText(entry.notes.join("\n"))}</system-out>`);
    return inner.length === 0 ? `${open} />` : `${open}>\n${inner.join("\n")}\n    </testcase>`;
  });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="nulladrift" ${counts}>`,
    `  <testsuite name="${suite}" ${counts}>`,
    ...body,
    "  </testsuite>",
    "</testsuites>",
    "",
  ].join("\n");
}
