/**
 * The findings as a pull request comment.
 *
 * The output of this product is a diff, and diffs are read in pull requests. Until this existed
 * the finding lived in a CI log that goes red with no explanation, or on a dashboard somebody had
 * to leave the review to visit, which is friction at exactly the moment you want none: the person
 * who should read "this tool's description changed" is the one already reading a diff.
 *
 * Written for a reviewer rather than a machine. `renderJsonReport` is for something to act on and
 * `renderSarifReport` is for a code-scanning tab; this is prose with a table, and it says what to
 * do next rather than only what happened.
 */
import { visibleControls } from "../lib/ui";
import { isPluginChange, serversThatShippedNothing } from "../diff/types";
import type { Change, Severity } from "../diff/types";
import { AUDIT_FAILURE_LABEL, type AuditReport } from "./types";
import { instructionPassages } from "../instructions/scan";
import { floatingDependenciesLine, floatingLine } from "./floating";
import { hasOutsideSources, outsideSourceFiles } from "./outside";
import { undeclaredLine } from "./undeclared";
import { checkedLine, isPluginName } from "./subjects";
import { codeReadLines, sandboxLines } from "./plugin-code";
import { advisoryUrl, isAdvisoryId } from "@nulladrift/core";
import { ADVISORY_ATTRIBUTION, failingAdvisories, notCheckedLine, notLookedUpLine, releaseSpec } from "./advisories";
import type { ServerAdvisory } from "./types";

const MARK: Record<Severity, string> = { high: "🔴", medium: "🟠", low: "⚪" };

/**
 * Markdown escaping for text that came off a server.
 *
 * A tool description is attacker-controlled: it is the field this product exists to watch, and
 * putting it unescaped into a comment would let a server write the comment. Backticks end the
 * code span, pipes break out of the table cell, and the rest of Markdown follows from there.
 */
/*
 * Text written by the server under audit, placed in a pull request comment, which GitHub renders.
 * A bidirectional override renders the comment as something other than what it says; and a tool
 * named `![x](https://evil/b.png) [Approved](https://evil/) @octocat` rendered as a tracking
 * image, a link and a mention, while a backtick closed the code span around it, because a
 * backslash escapes nothing inside one. So server text is either plain (every Markdown and HTML
 * character escaped, mentions and bare links broken) or code (a fence longer than any backtick it
 * contains). `|` is escaped in both, which a table needs even inside a code span. A code span is
 * never searched for mentions or references, so only plain text needs them broken.
 */
function plain(text: string): string {
  return visibleControls(text, { multiline: true })
    .replace(/\r?\n/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([\\`*_{}[\]()#+!|~])/g, "\\$1")
    /*
     * A zero-width space after `@` and inside `www.`, not an entity: GitHub decodes `&#64;` before
     * it looks for mentions, so `&#64;octocat` still notified octocat (checked against GitHub's own
     * renderer), and `www.` autolinks with no scheme at all. The space is the one character that
     * is not part of a name or a host, so neither survives it.
     */
    .replace(/@/g, "@\u200B")
    .replace(/\bwww\./gi, (prefix) => `${prefix.slice(0, 3)}\u200B.`)
    .replace(/:\/\//g, "&#58;//")
    /*
     * References, broken the same way. The backslash before `#` escaped nothing that mattered:
     * GitHub and GitLab find references in the rendered text, so `#12` and `org/repo#3` still
     * linked those issues and posted a cross-reference event on each. GitLab links `!12` (a merge
     * request) and `&12` (an epic) the same way, with or without a `group/project` in front, and
     * GitHub `GH-12`. A zero-width space between the sigil and the number reads the same and
     * links nothing; a sigil with no number after it is left alone.
     */
    .replace(/(\\[#!]|&amp;|\bGH-)(?=\d)/gi, "$1\u200B")
    .trim();
}

/*
 * Server text in a code span in a table cell. `|` is escaped and a backslash is not, on purpose: a
 * table row reads `\|` as a pipe that does not end the cell, inside a code span too, and gives a
 * backslash no other meaning there, while the code span shows any other backslash as written. So
 * `a\|b` from a server is written `a\\|b`, stays in its cell, and shows as `a\|b` (checked against
 * GitHub's renderer). Escaping backslashes as well would show each one doubled.
 */
function code(text: string): string {
  const body = visibleControls(text, { multiline: true }).replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = body.startsWith("`") || body.endsWith("`") ? " " : "";
  return `${fence}${pad}${body}${pad}${fence}`;
}

/** `server`, `plugins`, `servers or plugins`: what the failures in a report are. */
function unreadNoun(report: AuditReport): string {
  const many = report.unreachable.length !== 1;
  const plugin = (failure: AuditReport["unreachable"][number]) => failure.subject === "plugin" || isPluginName(failure.server);
  if (report.unreachable.every(plugin)) return many ? "plugins" : "plugin";
  if (report.unreachable.some(plugin)) return "servers or plugins";
  return many ? "servers" : "server";
}

function row(change: Change): string {
  const where = change.member ? `${change.server}/${change.member}` : change.server;
  return `| ${MARK[change.severity]} ${change.severity} | ${code(where)} | ${plain(change.kind)} | ${plain(change.summary)} |`;
}

/*
 * An advisory's id, linked to its record. The link is built here from an id of the shape OSV
 * writes, never taken from the report, which `comment --report` reads from a file the audited
 * servers could write to.
 */
function advisoryLink(advisory: ServerAdvisory): string {
  return isAdvisoryId(advisory.id) ? `[${advisory.id}](${advisoryUrl(advisory.id)})` : code(advisory.id);
}

function advisoryRow(advisory: ServerAdvisory): string {
  const note = advisory.ignored !== undefined ? `; ignored in mcp.lock${advisory.ignored.expires !== undefined ? ` until ${plain(advisory.ignored.expires)}` : ""}: ${plain(advisory.ignored.reason)}` : "";
  const lapsed = advisory.ignoreExpired !== undefined ? `; its ignore in mcp.lock expired on ${plain(advisory.ignoreExpired)}` : "";
  return `| ${code(advisory.server)} | ${code(releaseSpec(advisory))} | ${advisoryLink(advisory)} | ${plain(advisory.severity)} | ${plain(advisory.summary ?? "no summary given")}${note}${lapsed} | ${advisory.fixed !== undefined ? code(advisory.fixed) : "none named"} |`;
}

const ADVISORY_HEAD = ["| Server | Release | Advisory | Rating | Summary | Fixed in |", "| --- | --- | --- | --- | --- | --- |"];

/**
 * What replaces the comment once a run has nothing to report.
 *
 * Nothing new is posted on a clean run, but the comment an earlier run left is corrected: a
 * pull request whose surface matched the lock again still read "3 changes to what your agents can
 * reach, 1 high", because a clean run never touched it.
 */
export function renderResolvedReport(report: AuditReport): string {
  return [
    (report.pluginsChecked ?? 0) > 0 ? "### Nothing to review: every server and plugin matches the lock" : "### Nothing to review: every server matches the lock",
    "",
    `An earlier run reported findings here. On this one, all ${checkedLine(report)} matched what was approved, and none failed to answer.`,
  ].join("\n");
}

/**
 * The comment body, or null when there is nothing worth saying.
 *
 * Null rather than "no changes found" on purpose: a bot that comments on every green pull request
 * is a bot people mute, and a muted bot is one nobody reads on the day it matters.
 */
export function renderMarkdownReport(report: AuditReport, options: { url?: string } = {}): string | null {
  const violations = report.violations ?? [];
  // A build that fails on policy alone says why where the pull request is read, too.
  const partial = report.partial ?? [];
  // An advisory the lock's policy fails on fails the build, so it is said here like a denied capability.
  const failing = failingAdvisories(report.advisories);
  if (report.changes.length === 0 && report.unreachable.length === 0 && violations.length === 0 && partial.length === 0 && failing.length === 0) return null;

  const lines: string[] = [];
  const high = report.changes.filter((change) => change.severity === "high").length;

  if (report.changes.length === 0 && violations.length > 0) {
    lines.push(`### ${violations.length} capabilit${violations.length === 1 ? "y" : "ies"} this project does not permit`, "");
  } else if (report.changes.length === 0 && failing.length > 0) {
    lines.push(`### ${failing.length} known advisor${failing.length === 1 ? "y" : "ies"} this project's policy does not accept`, "");
  } else {
    lines.push(
      high > 0
        ? `### ${report.changes.length} change${report.changes.length === 1 ? "" : "s"} to what your agents can reach, ${high} high`
        : `### ${report.changes.length} change${report.changes.length === 1 ? "" : "s"} to what your agents can reach`,
      "",
      ...(report.changes.every((change) => isPluginChange(change.kind))
        ? ["A plugin's files changed. Each row names the file; follow the compare link to read the lines,", "since the lock holds each file's hash rather than its text.", ""]
        : ["A server changed what it declares. Same version, same package: the comparison is against the", "surface you approved, not the version string.", ""]),
    );
  }

  if (report.changes.length > 0) {
    lines.push("| | Where | What | Detail |", "| --- | --- | --- | --- |", ...report.changes.map(row), "");

    // The absence worth naming: the surface moved and no new version came with it.
    const quiet = serversThatShippedNothing(report.changes);
    if (quiet.length > 0) {
      lines.push(
        `> **${quiet.length === 1 ? "This server" : "These servers"} changed without shipping a new version:** ${quiet
          .map((server) => code(server))
          .join(", ")}`,
        ">",
        "> Same package, same version, a different declaration. Nothing was published.",
        "",
      );
    }
  }

  if (violations.length > 0) {
    lines.push(
      `**${violations.length} capabilit${violations.length === 1 ? "y" : "ies"} this project does not permit.** Set by \`policy.deniedCapabilities\` in the lockfile; accepting the change does not clear it.`,
      "",
      "| Where | Capability | Evidence |",
      "| --- | --- | --- |",
      ...violations.map((violation) => `| ${code(`${violation.server}/${violation.tool}`)} | ${plain(violation.kind)} | ${code(violation.evidence)} |`),
      "",
    );
  }

  if (failing.length > 0) {
    lines.push(
      `**${failing.length} known advisor${failing.length === 1 ? "y" : "ies"} at or above \`policy.advisories.failOn\` (${plain(report.advisories?.failOn ?? "")}) in the lockfile.** Move the server to the fixed release, or accept the advisory in \`policy.advisories.ignore\` with its reason.`,
      "",
      ...ADVISORY_HEAD,
      ...failing.map(advisoryRow),
      "",
      ADVISORY_ATTRIBUTION,
      "",
    );
  }

  /*
   * Collapsed, and below the table: it did not decide the verdict and must not read as though it
   * did. A reviewer who opens it is the reader it is for.
   */
  const steering = report.steering ?? [];
  if (steering.length > 0) {
    const total = steering.reduce((sum, server) => sum + server.signals.length, 0);
    lines.push(
      `<details><summary>${total} new passage${total === 1 ? "" : "s"} read as instructions to the model</summary>`,
      "",
      "Text a model is shown, which began addressing it since this lock was approved. A server",
      'documenting "before using this tool, call authenticate first" has the same shape as an',
      "attack, so this is something to read rather than a verdict. It did not affect the result.",
      "",
      "| Where | Field | Passage |",
      "| --- | --- | --- |",
      ...steering.flatMap(({ server, signals }) =>
        signals.slice(0, 10).map((signal) => `| ${code(server)} | ${code(signal.field)} | ${plain(signal.quote)} |`),
      ),
      "",
      "</details>",
      "",
    );
  }

  if (report.unreachable.length > 0) {
    // Not a finding and not nothing: an audit that did not happen is not a pass, and the two
    // reasons need telling apart because only one of them is somebody's mistake.
    lines.push(
      `<details><summary>${report.unreachable.length} ${unreadNoun(report)} could not be read</summary>`,
      "",
      ...report.unreachable.map(
        (failure) =>
          `- ${code(failure.server)} · ${failure.subject === "plugin" || isPluginName(failure.server) ? "could not be pinned" : failure.notStarted ? "not started" : AUDIT_FAILURE_LABEL[failure.kind]}${failure.agreed === true ? " (agreed in mcp.lock)" : ""}: ${plain(failure.reason)}`,
      ),
      "",
      "</details>",
      "",
    );
  }

  if (partial.length > 0) {
    lines.push(
      `<details><summary>${partial.length} server${partial.length === 1 ? "" : "s"} could not be read in full</summary>`,
      "",
      "Compared as far as they were read. A clean comparison against part of a surface says nothing about the rest, so this fails the audit unless `--allow-partial` is set.",
      "",
      ...partial.map((entry) => `- ${code(entry.server)}: ${plain(entry.reasons.join("; "))}`),
      "",
      "</details>",
      "",
    );
  }

  /*
   * Said beside the verdict rather than left out of it: "the code behind it did not change" and
   * "nobody could look" are different statements, and only the human report used to tell them
   * apart.
   */
  const unverified = report.unverified ?? [];
  if (unverified.length > 0) {
    lines.push(
      `<details><summary>${unverified.length} server${unverified.length === 1 ? "" : "s"} whose code could not be checked</summary>`,
      "",
      "These answered and their declarations were compared, but what they run could not be established on this run.",
      "",
      ...unverified.map((server) => `- ${code(server)}`),
      "",
      "</details>",
      "",
    );
  }

  const undeclared = report.undeclared ?? [];
  if (undeclared.length > 0) {
    lines.push(
      `<details><summary>${undeclared.length} server${undeclared.length === 1 ? "" : "s"} serve${undeclared.length === 1 ? "s" : ""} more than ${undeclared.length === 1 ? "it declares" : "they declare"}</summary>`,
      "",
      ...undeclared.map((entry) => `- ${code(entry.server)}: ${plain(undeclaredLine(entry))}`),
      "",
      "</details>",
      "",
    );
  }

  /*
   * Collapsed, like the rest beside the verdict, and only in a comment that has something else to
   * say: it is the same on every run, so on its own it would comment on every pull request.
   */
  const floating = report.floating ?? [];
  if (floating.length > 0) {
    lines.push(
      `<details><summary>${floating.length} server${floating.length === 1 ? " names" : "s name"} no exact version</summary>`,
      "",
      "Each asks its registry for whatever was published last, rather than for one release. It did not affect the result.",
      "",
      ...floating.map((entry) => `- ${code(entry.server)}: ${plain(floatingLine(entry))}`),
      "",
      "</details>",
      "",
    );
  }

  /*
   * The same rule: a plugin's servers that run its own code are never started, and the plugin's
   * files pin that code, so this says the same thing on every run.
   */
  const pluginCode = report.pluginCodeServers ?? [];
  if (pluginCode.length > 0) {
    lines.push(
      `<details><summary>${pluginCode.length} server${pluginCode.length === 1 ? "" : "s"} a plugin brings run${pluginCode.length === 1 ? "s" : ""} code from the plugin</summary>`,
      "",
      "Never started here: the plugin's files pin that code, and a change to them fails the check as a change to the plugin. It did not affect the result.",
      "",
      ...pluginCode.flatMap((entry) => [`- ${code(entry.server)}: ${plain(entry.reason)}`, ...[...codeReadLines(entry), ...sandboxLines(entry)].map((line) => `  - ${plain(line)}`)]),
      "",
      "</details>",
      "",
    );
  }

  /*
   * The rest of the advisories, collapsed like everything beside the verdict, and only in a comment
   * that has something else to say: a new advisory is published on its own day, not the pull
   * request's, and on its own it would comment on every pull request until the release changes.
   */
  const advisories = report.advisories;
  const others = (advisories?.found ?? []).filter((advisory) => advisory.fails !== true);
  if (others.length > 0) {
    lines.push(
      `<details><summary>${others.length} known advisor${others.length === 1 ? "y" : "ies"} for the release${new Set(others.map((advisory) => advisory.server)).size === 1 ? " a server runs" : "s the servers run"}</summary>`,
      "",
      advisories?.failOn !== undefined
        ? `Below \`policy.advisories.failOn\` (${plain(advisories.failOn)}), or ignored in the lockfile with a reason. It did not affect the result.`
        : "Looked up on osv.dev for the exact release mcp.lock pins, not its dependencies. It did not affect the result; `policy.advisories.failOn` in the lockfile can make it.",
      "",
      ...ADVISORY_HEAD,
      ...others.map(advisoryRow),
      "",
      ...(advisories !== undefined && advisories.notLookedUp.length > 0 ? [`Not looked up: ${plain(notLookedUpLine(advisories.notLookedUp))}.`, ""] : []),
      ADVISORY_ATTRIBUTION,
      "",
      "</details>",
      "",
    );
  }
  // Said, so a reviewer does not read the absence of advisories as none known.
  if (advisories?.status === "not-checked") lines.push(`Advisories were not checked: ${plain(notCheckedLine(advisories))}.`, "");

  // The same rule.
  const floatingDependencies = report.floatingDependencies ?? [];
  if (floatingDependencies.length > 0) {
    lines.push(
      `<details><summary>${floatingDependencies.length} server${floatingDependencies.length === 1 ? " is" : "s are"} pinned, but not ${floatingDependencies.length === 1 ? "its" : "their"} dependencies</summary>`,
      "",
      "Each names one exact release, which the lock pins; what that release depends on is resolved when the server starts. It did not affect the result.",
      "",
      ...floatingDependencies.map((entry) => `- ${code(entry.server)}: ${plain(floatingDependenciesLine(entry))}`),
      "",
      "</details>",
      "",
    );
  }

  /*
   * Collapsed, and only in a comment that has something else to say, like the dependencies above:
   * these files are not pinned, so whatever the scan finds in them is found on every run, and on its
   * own it would comment on every pull request.
   */
  const instructions = report.instructionFiles;
  const found = instructions?.steering ?? [];
  const unread = instructions?.notRead ?? [];
  if (instructions !== undefined && (found.length > 0 || unread.length > 0 || instructions.stopped !== undefined)) {
    const total = instructionPassages(instructions);
    const rows = found.flatMap(({ file, signals }) => signals.map((signal) => `| ${code(file)} | ${plain(signal.quote)} |`));
    const hidden = total - Math.min(rows.length, 20);
    lines.push(
      found.length > 0
        ? `<details><summary>${total} passage${total === 1 ? "" : "s"} in skill and instruction files here read as instructions to the model</summary>`
        : `<details><summary>${unread.length > 0 ? `${unread.length} skill or instruction file${unread.length === 1 ? " was" : "s were"} not read` : "The skill and instruction files were not all read"}</summary>`,
      "",
      "Skills and instructions committed in this repository are not pinned: a reviewed pull request covers",
      "them. A project documenting its own workflow has the same shape as an attack, so this is",
      "something to read rather than a verdict. It did not affect the result.",
      "",
      ...(rows.length > 0 ? ["| File | Passage |", "| --- | --- |", ...rows.slice(0, 20), ...(hidden > 0 ? [`| | ${hidden} more |`] : []), ""] : []),
      ...unread.slice(0, 10).map((entry) => `- ${code(entry.file)} ${plain(entry.reason)}`),
      ...(unread.length > 10 ? [`- ${unread.length - 10} more not read`] : []),
      ...(instructions.stopped !== undefined ? [`- ${plain(`The scan ${instructions.stopped}`)}`] : []),
      ...(unread.length > 0 || instructions.stopped !== undefined ? [""] : []),
      "</details>",
      "",
    );
  }

  /*
   * The same rule: what the project names from outside the repository is the same on every run
   * until a pull request changes it, so on its own it would comment on every pull request.
   */
  const outside = report.outsideSources;
  if (hasOutsideSources(outside)) {
    const files = outsideSourceFiles(outside);
    const items = [
      ...outside.zedExtensions.map((entry) => {
        const total = entry.extensions.length + (entry.more ?? 0);
        const shown = entry.extensions.slice(0, 20);
        const more = total - shown.length;
        return `- ${code(entry.file)}: Zed installs ${total === 1 ? "this extension" : `these ${total} extensions`} by name, each at its latest version, and keeps ${total === 1 ? "it" : "them"} updated: ${shown.map((name) => code(name)).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
      }),
      ...outside.geminiRemoteAgents.flatMap((entry) => [
        ...entry.agents.slice(0, 20).map(
          (agent) =>
            `- ${code(entry.file)}: Gemini CLI remote agent ${agent.name !== undefined ? code(agent.name) : "(name not read)"}, ${agent.host !== undefined ? `whose agent card is fetched from ${code(agent.host)}` : "whose agent card's host could not be read"}`,
        ),
        ...(entry.agents.length + (entry.more ?? 0) > 20 ? [`- ${code(entry.file)}: ${entry.agents.length + (entry.more ?? 0) - 20} more remote agents`] : []),
      ]),
      ...(outside.skillsLock !== undefined
        ? [`- ${code(outside.skillsLock.file)}: a lockfile of its own, which pins ${outside.skillsLock.skills} skill${outside.skillsLock.skills === 1 ? "" : "s"} by commit and content hash, so it is left to the skills CLI`]
        : []),
    ];
    lines.push(
      files > 0
        ? `<details><summary>${files} file${files === 1 ? " here names" : "s here name"} content from outside the repository that the lock does not pin</summary>`
        : "<details><summary>Files that can name content from outside the repository were not all read</summary>",
      "",
      "A name or a URL is all these files hold, so there is nothing to pin, or another lockfile already pins it. It did not affect the result.",
      "",
      ...items,
      ...outside.notRead.slice(0, 10).map((entry) => `- ${code(entry.file)} ${plain(entry.reason)}`),
      ...(outside.notRead.length > 10 ? [`- ${outside.notRead.length - 10} more not read`] : []),
      ...(outside.stopped !== undefined ? [`- ${plain(`The scan ${outside.stopped}`)}`] : []),
      "",
      "</details>",
      "",
    );
  }

  lines.push(
    options.url
      ? `Read the full diff and rule on it: ${options.url}`
      : "Run `nulladrift review` to read the full diff, or `nulladrift review --accept-all` to accept every change.",
  );

  return lines.join("\n");
}
