/**
 * The words for a known advisory, the same in `check`, `review`, SARIF, JUnit and the pull request
 * comment. Everything an advisory carries besides its id is a third party's text (OSV's summary,
 * a database's fixed version), so each medium escapes what this returns as it escapes server text.
 */
import type { AdvisoryCheck, ServerAdvisory } from "./types";

/**
 * Credit for the records, which come from the databases OSV.dev aggregates. GitHub's and the
 * Python Packaging Authority's are published under CC-BY 4.0, which asks for credit and a link;
 * each finding links to its record on osv.dev, whose page links to the database it came from.
 */
export const ADVISORY_ATTRIBUTION =
  "Advisory records from OSV.dev, which collects them from the GitHub Advisory Database (CC-BY 4.0), the PyPI Advisory Database (CC-BY 4.0) and others; each record's page on osv.dev links to its source.";

/** `name@1.2.3`, or `name==1.2.3` for PyPI: the release as its ecosystem writes it. */
export function releaseSpec(advisory: Pick<ServerAdvisory, "ecosystem" | "name" | "version">): string {
  return `${advisory.name}${advisory.ecosystem === "pypi" ? "==" : "@"}${advisory.version}`;
}

/** What follows the id: the summary, the fix, and what the policy made of it. No id, no link. */
export function advisoryDetail(advisory: ServerAdvisory): string {
  const parts = [
    advisory.summary ?? "no summary given",
    advisory.fixed !== undefined ? `fixed in ${advisory.fixed}` : "no fixed release named",
    ...(advisory.ignored !== undefined
      ? [`ignored${advisory.ignored.expires !== undefined ? ` until ${advisory.ignored.expires}` : ""} in mcp.lock: ${advisory.ignored.reason}`]
      : []),
    ...(advisory.ignoreExpired !== undefined ? [`its ignore in mcp.lock expired on ${advisory.ignoreExpired}`] : []),
  ];
  return parts.join("; ");
}

/** One line for an advisory, for a medium with no columns: severity, id, summary, fix, link. */
export function advisoryLine(advisory: ServerAdvisory): string {
  return `${advisory.severity} ${advisory.id}: ${advisoryDetail(advisory)}. ${advisory.url}`;
}

/** `docs, notes (remote server); memory (container image)`: what was not looked up, grouped by why, a few names each. */
export function notLookedUpLine(entries: AdvisoryCheck["notLookedUp"], perReason = 5): string {
  const byReason = new Map<string, string[]>();
  for (const entry of entries) byReason.set(entry.reason, [...(byReason.get(entry.reason) ?? []), entry.server]);
  return [...byReason]
    .map(([reason, servers]) => `${servers.slice(0, perReason).join(", ")}${servers.length > perReason ? ` +${servers.length - perReason}` : ""} (${reason})`)
    .join("; ");
}

/** The servers with advisories, in order, each with its release and its advisories. */
export function advisoriesByServer(found: readonly ServerAdvisory[]): Array<{ server: string; release: string; advisories: ServerAdvisory[] }> {
  const groups = new Map<string, ServerAdvisory[]>();
  for (const advisory of found) groups.set(advisory.server, [...(groups.get(advisory.server) ?? []), advisory]);
  return [...groups].map(([server, advisories]) => ({ server, release: releaseSpec(advisories[0]!), advisories }));
}

/** What the lookup did, in one sentence, when it found nothing to list: none known, not looked up, or turned off. */
export function advisoryStatusLine(check: AdvisoryCheck): string | undefined {
  const skipped = check.notLookedUp.length > 0 ? ` Not looked up: ${notLookedUpLine(check.notLookedUp)}.` : "";
  if (check.status === "off") return `Advisories were not looked up: ${check.reason ?? "turned off"}.`;
  if (check.status === "not-checked" || check.found.length > 0) return undefined;
  if (check.lookedUp > 0) return `No known advisories for the ${check.lookedUp} npm or PyPI release(s) pinned here (osv.dev).${skipped}`;
  return check.notLookedUp.length > 0 ? `No npm or PyPI release here was looked up on osv.dev.${skipped}` : undefined;
}

/** `advisories not checked: <why>`, and, when the lock asks to fail on them, that it did not. */
export function notCheckedLine(check: AdvisoryCheck): string {
  return `${check.reason ?? "the lookup did not finish"}${check.failOn !== undefined ? `; policy.advisories.failOn (${check.failOn}) was not applied, and does not fail the check when the lookup cannot finish` : ""}`;
}

/** The sentence under a list of advisories: whether any fails the check, and why. */
export function advisoryVerdictLine(check: AdvisoryCheck): string {
  const failing = check.found.filter((advisory) => advisory.fails === true).length;
  if (failing > 0) return `${failing} of them ${failing === 1 ? "fails" : "fail"} the check: policy.advisories.failOn in mcp.lock is ${check.failOn}.`;
  if (check.failOn !== undefined) return `None of them fails the check: policy.advisories.failOn in mcp.lock is ${check.failOn}.`;
  return "This did not change the verdict; policy.advisories.failOn in mcp.lock can make it.";
}

/** The advisories that fail `check` under the lock's policy. */
export function failingAdvisories(check: AdvisoryCheck | undefined): ServerAdvisory[] {
  return (check?.found ?? []).filter((advisory) => advisory.fails === true);
}
