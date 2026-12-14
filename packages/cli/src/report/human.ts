/** The default output: what moved, worst first, in language a reviewer can act on. */
import { serversThatShippedNothing } from "../diff/types";
import type { Change, Severity } from "../diff/types";
import { bold, dim, elideMiddle, green, red, truncate, yellow, visibleControls, visibleLines } from "../lib/ui";
import { instructionPassages } from "../instructions/scan";
import { floatingDependenciesLine, floatingLine } from "./floating";
import { renderOutsideSources } from "./outside";
import type { AuditReport } from "./types";
import { undeclaredLine } from "./undeclared";
import { checkedLine, isPluginName } from "./subjects";
import { codeReadLines, sandboxLines } from "./plugin-code";
import { ADVISORY_ATTRIBUTION, advisoriesByServer, advisoryDetail, advisoryStatusLine, advisoryVerdictLine, failingAdvisories, notCheckedLine, notLookedUpLine } from "./advisories";
import type { ServerAdvisory } from "./types";

const MARK: Record<Severity, (text: string) => string> = {
  high: red,
  medium: yellow,
  low: dim,
};

function renderTextChange(before: unknown, after: unknown): string[] {
  const lines: string[] = [];
  if (typeof before === "string") lines.push(`      ${red(`- ${truncate(before)}`)}`);
  if (typeof after === "string") lines.push(`      ${green(`+ ${truncate(after)}`)}`);
  return lines;
}

function renderChange(change: Change): string[] {
  // Every string here can come from a server, and a terminal executes escape sequences: a version
  // string could repaint the screen to read "match" or write to the clipboard. Shown, not obeyed.
  const where = visibleControls(change.member ? `${change.server} › ${change.member}` : change.server);
  const lines = [`  ${MARK[change.severity](change.severity.padEnd(6))} ${bold(where)}  ${dim(change.kind)}`, `      ${visibleControls(change.summary)}`];

  // Text that reaches the model is the finding a reviewer most needs to actually read.
  if (change.kind === "tool.description.changed" || change.kind === "server.instructions.changed") {
    lines.push(...renderTextChange(change.before, change.after));
  }
  return lines;
}


/**
 * Text that began addressing the model since the lock was approved.
 *
 * Printed beside the verdict and never part of it. `check` already fails on the change itself --
 * the text moved, so it is drift -- and this says what the new text now says, which is the part
 * a reviewer would otherwise have to notice unaided.
 */
function renderSteering(report: AuditReport): string[] {
  const found = report.steering ?? [];
  if (found.length === 0) return [];

  const total = found.reduce((sum, server) => sum + server.signals.length, 0);
  const lines = [
    yellow(`${total} new passage(s) in ${found.length} ${found.every((entry) => isPluginName(entry.server)) ? "plugin(s)" : found.some((entry) => isPluginName(entry.server)) ? "server(s) and plugin(s)" : "server(s)"} read as instructions to the model:`),
    "",
  ];
  for (const { server, signals } of found) {
    lines.push(`  ${bold(visibleControls(server))}`);
    const byField = new Map<string, string[]>();
    for (const signal of signals) byField.set(signal.field, [...(byField.get(signal.field) ?? []), signal.quote]);
    const fields = [...byField];
    for (const [field, quotes] of fields.slice(0, 4)) {
      const more = quotes.length > 1 ? ` (+${quotes.length - 1} more here)` : "";
      lines.push(`      ${dim(`${elideMiddle(field, 52)}: ${truncate(quotes[0] ?? "", 72)}${more}`)}`);
    }
    if (fields.length > 4) lines.push(`      ${dim(`+${fields.length - 4} more field(s)`)}`);
  }
  lines.push("", dim("This did not change the verdict. Read the passages and decide; a server documenting"), dim("\"before using this tool, call authenticate first\" has the same shape as an attack."), "");
  return lines;
}


/**
 * Passages in the skill and instruction files committed here, and any of those files not read.
 *
 * Said on every run that finds one, since these files are not pinned and there is no approved copy
 * to compare with; and only then, so a clean project prints nothing. Beside the verdict, never part
 * of it: the change to the file is the pull request's to review.
 */
function renderInstructionFiles(report: AuditReport): string[] {
  const scan = report.instructionFiles;
  if (scan === undefined) return [];
  const found = scan.steering;
  const unread = scan.notRead;
  if (found.length === 0 && unread.length === 0 && scan.stopped === undefined) return [];

  const lines: string[] = [];
  if (found.length > 0) {
    const total = instructionPassages(scan);
    lines.push(yellow(`${total} passage(s) in ${found.length} skill or instruction file(s) read as instructions to the model:`), "");
    for (const entry of found.slice(0, 10)) {
      lines.push(`  ${bold(visibleControls(entry.file))}`);
      for (const signal of entry.signals.slice(0, 3)) lines.push(`      ${dim(truncate(signal.quote, 72))}`);
      const more = Math.max(0, entry.signals.length - 3) + (entry.more ?? 0);
      if (more > 0) lines.push(`      ${dim(`+${more} more here`)}`);
    }
    if (found.length > 10) lines.push(`  ${dim(`+${found.length - 10} more file(s)`)}`);
    lines.push("");
  }
  if (unread.length > 0 || scan.stopped !== undefined) {
    lines.push(yellow(found.length > 0 ? "Not read:" : "Skill or instruction file(s) not read:"));
    for (const entry of unread.slice(0, 10)) lines.push(`  ${visibleControls(entry.file)} ${visibleLines(entry.reason, "      ")}`);
    if (unread.length > 10) lines.push(`  ${dim(`+${unread.length - 10} more`)}`);
    if (scan.stopped !== undefined) lines.push(`  ${visibleLines(`The scan ${scan.stopped}`, "      ")}`);
    lines.push("");
  }
  lines.push(
    dim("These files are not pinned: a reviewed pull request covers them. This did not change the"),
    dim("verdict; a project documenting its own workflow has the same shape as an attack."),
    "",
  );
  return lines;
}

/**
 * Capabilities the committed policy forbids.
 *
 * Printed above drift, because it is the finding that acceptance cannot clear: `review` writes
 * the new surface into the lock and this still fails, which is what makes it a policy rather
 * than a default.
 */
function renderViolations(report: AuditReport): string[] {
  const found = report.violations ?? [];
  if (found.length === 0) return [];
  const lines = ["", bold(red(`${found.length} capability(ies) this project does not permit:`)), ""];
  for (const violation of found) {
    lines.push(
      `  ${red("denied")} ${bold(visibleControls(`${violation.server} \u203a ${violation.tool}`))}  ${dim(violation.kind)}`,
      // The evidence is an argument name, which the server chose.
      `      ${violation.severity} \u00b7 ${visibleControls(violation.evidence)}`,
    );
  }
  lines.push(
    "",
    dim("Set by `policy.deniedCapabilities` in the lockfile. Accepting the change does not clear"),
    dim("this; remove the capability, or change the policy deliberately."),
    "",
  );
  return lines;
}

const ADVISORY_MARK: Record<ServerAdvisory["severity"], (text: string) => string> = { critical: red, high: red, medium: yellow, low: dim, unrated: dim };

/**
 * Known advisories for the releases the servers run, one line each under its server: rating, id,
 * summary, the release that fixes it, and the record's link. Said on a clean run too, like
 * `floating`: an advisory is published when it is, not when the project changes. Beside the
 * verdict unless the lock's policy fails on it; a lookup that did not finish is said, and fails
 * nothing.
 */
export function renderAdvisories(report: Pick<AuditReport, "advisories">): string[] {
  const check = report.advisories;
  if (check === undefined) return [];
  if (check.status === "not-checked") return [`${yellow("advisories not checked:")} ${visibleControls(notCheckedLine(check))}`, ""];
  if (check.found.length === 0) {
    const status = advisoryStatusLine(check);
    return status === undefined ? [] : [dim(visibleControls(status)), ""];
  }

  const groups = advisoriesByServer(check.found);
  const failing = failingAdvisories(check).length;
  const lines = [(failing > 0 ? red : yellow)(`${check.found.length} known advisory(ies) for the release ${groups.length} server(s) run:`)];
  for (const group of groups) {
    // OSV's text and the lock's reasons, so escaped like any text this tool did not write.
    lines.push(`  ${bold(visibleControls(group.server))}  ${dim(visibleControls(group.release))}`);
    for (const advisory of group.advisories) {
      const mark = advisory.ignored !== undefined ? dim : ADVISORY_MARK[advisory.severity];
      const state = advisory.fails ? ` ${red("fails")}` : advisory.ignored !== undefined ? ` ${dim("ignored")}` : "";
      lines.push(`      ${mark(advisory.severity.padEnd(8))} ${visibleControls(advisory.id)}${state}  ${visibleControls(advisoryDetail(advisory))}  ${dim(visibleControls(advisory.url))}`);
    }
  }
  lines.push(failing > 0 ? red(`  ${advisoryVerdictLine(check)}`) : dim(`  ${advisoryVerdictLine(check)}`));
  if (check.notLookedUp.length > 0) lines.push(dim(`  Not looked up: ${visibleControls(notLookedUpLine(check.notLookedUp))}.`));
  lines.push(dim(`  ${ADVISORY_ATTRIBUTION}`), "");
  return lines;
}

export function renderHumanReport(report: AuditReport): string {
  const lines: string[] = [];

  // Above drift, because it is the one finding that accepting the change does not clear.
  lines.push(...renderViolations(report));

  if (report.changes.length > 0) {
    /*
     * "Drift in 1 of 0 server(s)" is what this printed when a server was removed from the config:
     * the drift is real and the denominator is how many were reachable to compare, which is now
     * none. Say that instead of pairing the two numbers as if they were a fraction.
     */
    const drifted = new Set(report.changes.map((change) => change.server)).size;
    const checked = report.serversChecked + (report.pluginsChecked ?? 0);
    const noun = (report.pluginsChecked ?? 0) > 0 ? "subject(s)" : "server(s)";
    /*
     * Not a fraction. `drifted` counts servers in the lock that moved, including ones the config
     * no longer declares; `serversChecked` counts the ones that answered. A lock carrying entries
     * for servers that are gone printed "Drift in 50001 of 1 server(s)".
     */
    const heading =
      drifted > checked ? `Drift in ${drifted} ${noun}; ${checked} still configured:` : `Drift in ${drifted} of ${checked} ${noun}:`;
    lines.push("", bold(heading), "");
    for (const change of report.changes) lines.push(...renderChange(change), "");

    /*
     * Said out loud, because it is the sharpest thing in the report and it is an absence.
     * A surface that moved beside a version bump is a release. A surface that moved while the
     * version stayed exactly where it was means nothing was published: same package, same
     * version, different instructions reaching the model.
     */
    const quiet = serversThatShippedNothing(report.changes);
    if (quiet.length > 0) {
      lines.push(
        yellow(`${quiet.length === 1 ? "This server" : "These servers"} changed without shipping a new version:`),
        ...quiet.map((server) => `  ${bold(visibleControls(server))}`),
        "",
      );
    }
  }

  if (report.unreachable.length > 0) {
    const unpinned = report.unreachable.filter((failure) => failure.subject === "plugin" || isPluginName(failure.server)).length;
    const unread = report.unreachable.length - unpinned;
    const what = [unread > 0 ? `audit ${unread} server(s)` : "", unpinned > 0 ? `pin ${unpinned} plugin(s)` : ""].filter(Boolean).join(" or ");
    lines.push(bold(`Could not ${what}:`), "");
    for (const failure of report.unreachable) {
      const label =
        failure.subject === "plugin" || isPluginName(failure.server)
          ? red("not pinned")
          : failure.notStarted
            ? yellow("not started")
            : failure.kind === "auth"
            ? yellow("needs creds")
            : failure.kind === "forbidden"
              ? yellow("not permitted")
              : red("unreachable");
      // Agreed to in the lock: still not audited, and said, but not an unfinished audit.
      const agreed = failure.agreed === true ? `  ${dim("agreed in mcp.lock")}` : "";
      lines.push(`  ${label} ${bold(visibleControls(failure.server))}${agreed}`, `      ${visibleLines(failure.reason, "      ")}`, "");
    }
  }

  const unverified = report.unverified ?? [];
  if (unverified.length > 0) {
    const reasons = report.unverifiedReasons ?? {};
    lines.push(
      yellow(`Could not establish what ${unverified.length} server(s) run:`),
      ...unverified.flatMap((server) => [
        `  ${bold(visibleControls(server))}`,
        // The config's words and paths, so escaped like any text this tool did not write.
        ...(Object.hasOwn(reasons, server) ? reasons[server]! : []).map((reason) => `      ${visibleLines(reason, "      ")}`),
      ]),
      dim("  Their surfaces were checked; the package or file behind them was not. A pin the config names exactly is kept."),
      "",
    );
  }

  /*
   * Said on a clean run too. It is about the next upstream release, which otherwise arrives as
   * drift that reads as the server's doing, when it was the configuration that let it in.
   */
  const floating = report.floating ?? [];
  if (floating.length > 0) {
    lines.push(yellow(`${floating.length} server(s) name no exact version:`));
    for (const entry of floating) lines.push(`  ${bold(visibleControls(entry.server))}`, `      ${floatingLine(entry)}`);
    lines.push(dim("  This did not change the verdict."), "");
  }

  // Said on a clean run too, like `floating`: what the pin leaves to the launcher, not a change to it.
  const floatingDependencies = report.floatingDependencies ?? [];
  if (floatingDependencies.length > 0) {
    lines.push(yellow(`${floatingDependencies.length} server(s) are pinned, but not their dependencies:`));
    for (const entry of floatingDependencies) lines.push(`  ${bold(visibleControls(entry.server))}`, `      ${floatingDependenciesLine(entry)}`);
    lines.push(dim("  This did not change the verdict."), "");
  }

  lines.push(...renderAdvisories(report));

  // Said on a clean run too, like `floating`: it describes the surface, not a change to it.
  const undeclared = report.undeclared ?? [];
  if (undeclared.length > 0) {
    lines.push(yellow(`${undeclared.length} server(s) serve more than they declare:`));
    for (const entry of undeclared) lines.push(`  ${bold(visibleControls(entry.server))}`, `      ${undeclaredLine(entry)}`);
    lines.push(dim("  This did not change the verdict."), "");
  }

  /*
   * Read as far as the server would let it be, and compared that far. Said before any verdict, and
   * never followed by a tick: a match against part of a surface is not a match.
   */
  const partial = report.partial ?? [];
  if (partial.length > 0) {
    lines.push(yellow(`Could not read ${partial.length} server(s) in full:`));
    for (const entry of partial) {
      lines.push(`  ${bold(visibleControls(entry.server))}`);
      for (const reason of entry.reasons) lines.push(`      ${visibleLines(reason, "      ")}`);
    }
    lines.push(dim("  Compared as far as they were read. This fails the audit; --allow-partial makes it a warning."), "");
  }

  // Said on a clean run too, like `unverified`: what the pin leaves out, not a change to it.
  const gaps = Object.entries(report.pluginGaps ?? {}).filter(([, list]) => list.length > 0);
  if (gaps.length > 0) {
    lines.push(yellow(`${gaps.length} plugin(s) are pinned with something left out:`));
    for (const [name, list] of gaps) lines.push(`  ${bold(visibleControls(name))}`, ...list.map((gap) => `      ${visibleLines(gap, "      ")}`));
    lines.push(dim("  This did not change the verdict."), "");
  }

  // Said on a clean run too: a plugin's own code, pinned by its files and never started.
  const pluginCode = report.pluginCodeServers ?? [];
  if (pluginCode.length > 0) {
    lines.push(yellow(`${pluginCode.length} server(s) a plugin brings run code from the plugin:`));
    for (const entry of pluginCode) {
      lines.push(`  ${bold(visibleControls(entry.server))}`, `      ${visibleLines(entry.reason, "      ")}`);
      for (const line of codeReadLines(entry)) lines.push(`      ${dim(visibleLines(line, "      "))}`);
      for (const line of sandboxLines(entry)) lines.push(`      ${dim(visibleLines(line, "      "))}`);
    }
    lines.push(dim("  Never started here; a change to the plugin's files fails the check. This did not change the verdict."), "");
  }

  lines.push(...renderSteering(report));
  lines.push(...renderInstructionFiles(report));
  // Said on a clean run too, like `floating`: what the project names that the lock cannot pin.
  lines.push(...renderOutsideSources(report.outsideSources));

  const failing = failingAdvisories(report.advisories).length;
  if (report.changes.length === 0 && report.unreachable.length === 0 && (report.violations ?? []).length === 0 && partial.length === 0 && failing === 0) {
    lines.push(green(`✓ ${checkedLine(report)} match ${report.lockPath}`));
    return `${lines.join("\n")}\n`;
  }
  // Not drift and not cleared by `review`: the release has to change, or the advisory be accepted in the lock, with a reason.
  if (failing > 0) {
    lines.push(red(`${failing} known advisory(ies) fail this check under policy.advisories.failOn.`));
    lines.push(dim("Move the server to the fixed release, or accept the advisory in policy.advisories.ignore with its reason."));
  }

  const counts = { high: 0, medium: 0, low: 0 };
  for (const change of report.changes) counts[change.severity] += 1;

  if (report.changes.length > 0) {
    lines.push(dim(`${counts.high} high · ${counts.medium} medium · ${counts.low} low`));
    lines.push(dim("Review with `nulladrift review`, or accept everything with `nulladrift review --accept-all`."));
  }
  if (report.unreachable.length > 0) {
    lines.push(
      report.unreachable.every((failure) => failure.agreed === true)
        ? dim("Each is left unaudited by an agreement in mcp.lock, as it is reached now. Reached differently, it fails the audit again.")
        : dim(
            "A server that cannot be checked, or a plugin that cannot be pinned, fails the audit unless mcp.lock agrees to leave it unaudited as it is reached now (accept it in `nulladrift review`). --allow-unreachable downgrades every one to a warning.",
          ),
    );
    if (report.unreachable.some((failure) => failure.notStarted)) {
      lines.push(
        dim("`not started` is a server a plugin brings whose definition mcp.lock has not approved: check starts one only as"),
        dim("a person approved it. `nulladrift review` starts it and shows what it serves before you accept it."),
      );
    }
    if (report.unreachable.some((failure) => failure.kind === "auth")) {
      lines.push(
        dim("`needs creds` means the server would not accept this client, not that it is down. The tool"),
        dim("list a server shows may depend on who is asking, so auditing without credentials would pin"),
        dim("the wrong surface. Run `nulladrift login <server>` once, or set oauth.clientId/clientSecret"),
        dim("for CI."),
      );
    }
    /*
     * Deliberately not the same advice as above. A 403 means the credential was accepted and this
     * identity is still not permitted, so sending somebody back to `login` sends them round a loop
     * they have already been round. The usual cause is a URL that names a tenant the account does
     * not belong to, which no amount of re-authorizing will fix.
     */
    if (report.unreachable.some((failure) => failure.kind === "forbidden")) {
      lines.push(
        dim("`not permitted` means your credentials were accepted and refused. Running `nulladrift login`"),
        dim("again will not change that. Check the server URL for an organization or project you do not"),
        dim("belong to, and whether the grant covers that resource."),
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
