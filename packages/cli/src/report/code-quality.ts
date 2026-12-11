/**
 * `check --code-quality`: the audit as a GitLab Code Quality report.
 *
 * GitLab shows a Code Quality report in the merge request on every tier, new findings and resolved
 * ones against the target branch, which needs nothing installed: a job writes the file and names it
 * under `artifacts: reports: codequality:`. The format is a subset of Code Climate's: an array of
 * issues, each with a description, a check name, a fingerprint, a severity and a location with a
 * line. GitLab ignores an issue without all five.
 *
 * The fingerprint is the SARIF report's, so a change keeps one identity whichever way it is shown,
 * and the same change on the next pipeline is recognised rather than reported as new.
 */
import type { Severity } from "@nulladrift/core";
import { visibleControls } from "../lib/ui";
import { escapeInvisibleJson } from "./json";
import { COMMITTED_STEERING_RULE, committedFingerprint, fingerprint, fingerprintOf, sarifUri } from "./sarif";
import { AUDIT_FAILURE_LABEL, type AuditReport } from "./types";
import { advisoryLine, releaseSpec } from "./advisories";

type CodeQualitySeverity = "info" | "minor" | "major" | "critical" | "blocker";

interface Issue {
  description: string;
  check_name: string;
  fingerprint: string;
  severity: CodeQualitySeverity;
  location: { path: string; lines: { begin: number } };
}

const SEVERITY: Record<Severity, CodeQualitySeverity> = { high: "critical", medium: "major", low: "minor" };

export function renderCodeQualityReport(report: AuditReport): string {
  const path = sarifUri(report);
  const line = (server: string) => report.lockLines?.[server] ?? 1;
  /*
   * The description is server text for a person to read in the merge request, so it is escaped as
   * the pull request comment escapes it: shown, not obeyed. A right-to-left override (U+202E) or a
   * C1 CSI (U+009B) in a tool name reached stdout and GitLab's widget as it was. Escaping the JSON
   * alone, as `--json` does, would keep stdout clean, but GitLab decodes it before showing it.
   * Found in a security review.
   */
  const issue = (server: string, check: string, severity: CodeQualitySeverity, description: string, id: string): Issue => ({
    description: visibleControls(description, { multiline: true }),
    check_name: check,
    fingerprint: id,
    severity,
    location: { path, lines: { begin: line(server) } },
  });

  const issues: Issue[] = [
    ...report.changes.map((change) =>
      issue(change.server, change.kind, SEVERITY[change.severity], `${change.server}${change.member ? ` › ${change.member}` : ""}: ${change.summary}`, fingerprint(change)),
    ),
    // The verdict's other half: a capability the committed policy forbids fails the build whatever was accepted.
    ...(report.violations ?? []).map((violation) =>
      issue(
        violation.server,
        "policy.capability.denied",
        "blocker",
        `${violation.server} › ${violation.tool}: ${violation.kind} is not permitted here (${violation.evidence})`,
        fingerprintOf(["policy.capability.denied", violation.server, violation.tool, violation.kind]),
      ),
    ),
    ...report.unreachable.map((failure) =>
      issue(failure.server, "server.unread", "major", `${failure.server}: could not be audited (${AUDIT_FAILURE_LABEL[failure.kind]}). ${failure.reason}`, fingerprintOf(["server.unread", failure.server])),
    ),
    ...(report.partial ?? []).map((entry) =>
      issue(entry.server, "server.partial", "major", `${entry.server}: could not be read in full. ${entry.reasons.join("; ")}`, fingerprintOf(["server.partial", entry.server])),
    ),
    /*
     * Known advisories for the release a server runs. A blocker when the lock's policy fails the
     * check on it, like a denied capability; information otherwise, and none for one it ignores.
     */
    ...(report.advisories?.found ?? [])
      .filter((advisory) => advisory.ignored === undefined)
      .map((advisory) =>
        issue(
          advisory.server,
          "server.artifact.advisory",
          advisory.fails ? "blocker" : "info",
          `${advisory.server}: ${releaseSpec(advisory)} has a known advisory, ${advisoryLine(advisory)}`,
          fingerprintOf(["server.artifact.advisory", advisory.server, advisory.id]),
        ),
      ),
    // Beside the verdict: text addressing the model, which never fails a build.
    ...(report.steering ?? []).flatMap(({ server, signals }) =>
      signals.map((signal) =>
        issue(server, "surface.steering", "info", `${server} › ${signal.field}: ${signal.quote}`, fingerprintOf(["surface.steering", server, signal.field, signal.kind])),
      ),
    ),
    // The same, in the skill and instruction files committed here, located on the file itself.
    ...(report.instructionFiles?.steering ?? []).flatMap(({ file, signals }) =>
      signals.map<Issue>((signal) => ({
        description: visibleControls(`${file}: ${signal.quote}`, { multiline: true }),
        check_name: COMMITTED_STEERING_RULE,
        fingerprint: committedFingerprint(file, signal),
        severity: "info",
        location: { path: file, lines: { begin: 1 } },
      })),
    ),
  ];
  // As `--json` and SARIF are written, for anything above that is not a description.
  return `${escapeInvisibleJson(JSON.stringify(issues, null, 2))}\n`;
}

/**
 * Where each server's entry starts in a lockfile's text, 1-based. The lock is written by this tool
 * with two spaces of indent and one subject per key under `subjects`, which is what this reads; a
 * server it cannot find points at line 1, which GitLab still shows.
 */
export function lockLinesOf(text: string, servers: readonly string[]): Record<string, number> {
  const lines = text.split("\n");
  const subjects = lines.findIndex((entry) => entry.startsWith('  "subjects": {'));
  const out: Record<string, number> = {};
  if (subjects === -1) return out;
  for (const server of servers) {
    const key = `    ${JSON.stringify(server)}: {`;
    const index = lines.findIndex((entry, at) => at > subjects && entry === key);
    if (index !== -1) out[server] = index + 1;
  }
  return out;
}
