/**
 * `nulladrift issue --report <file>`: keep one issue open while a branch's servers drift.
 *
 * For a scheduled job on the default branch: `check --json` audits, in a step with no token that
 * can write; this reads its report and opens, updates or closes the branch's issue, starting no
 * server. See `report/issue.ts` for why the two are never one process.
 *
 * Never fatal past a readable report. The verdict is `check`'s exit code, and the step that ran it
 * has already passed or failed on it; an issue that could not be written is said out loud instead.
 */
import { isAbsolute, relative, sep } from "node:path";
import { EXIT_CLEAN, EXIT_INCOMPLETE, type ExitCode } from "../lib/exit";
import { readingOrigin } from "../lib/origin";
import { dim, red, visibleControls, yellow } from "../lib/ui";
import { issueTargetFromEnvironment, syncIssue, type IssueOutcome, type IssueTarget } from "../report/issue";
import { readCheckReport } from "../report/read";
import type { AuditReport } from "../report/types";

export interface IssueOptions {
  report: string | undefined;
  /** The branch the issue is for. Else from CI, then the checked-out branch. */
  ref?: string;
  projectRoot: string;
}

/** Long enough for any branch a host accepts in a title; a report saying otherwise was not written by check. */
const MAX_NAME = 200;

export async function runIssue(options: IssueOptions, env: NodeJS.ProcessEnv = process.env): Promise<ExitCode> {
  if (!options.report) {
    process.stderr.write(`${red("issue needs --report <file>: the output of `nulladrift check --json`.")}\n`);
    return EXIT_INCOMPLETE;
  }
  let report: AuditReport;
  let exitCode: 0 | 1 | 2;
  try {
    const read = await readCheckReport(options.report);
    if (read.exitCode === undefined) throw new Error("it has no exitCode, so it cannot say whether the check passed");
    ({ report, exitCode } = { report: read.report, exitCode: read.exitCode });
  } catch (error) {
    process.stderr.write(`${red(`issue: cannot use ${visibleControls(options.report)}:`)} ${visibleControls((error as Error).message)}\n`);
    return EXIT_INCOMPLETE;
  }

  const lock = lockName(report.lockPath, options.projectRoot);
  const where = issueTargetFromEnvironment(env);
  if ("problem" in where) {
    process.stderr.write(`${dim(`issue: nothing written: ${where.problem}`)}\n`);
    return EXIT_CLEAN;
  }

  const ref = readingOrigin(options.projectRoot, { ref: options.ref }, env).ref;
  if (!ref) {
    process.stderr.write(`${yellow("issue:")} could not tell which branch this is, so there is no issue to keep. Pass --ref <branch>.\n`);
    return EXIT_CLEAN;
  }
  if (ref.length > MAX_NAME || lock.length > MAX_NAME) {
    process.stderr.write(`${yellow("issue:")} the branch or lockfile name is longer than ${MAX_NAME} characters, so no issue was touched.\n`);
    return EXIT_CLEAN;
  }

  try {
    const outcome = await syncIssue(where.target, { report, exitCode, ref, lock });
    const said = describe(outcome, where.target, ref);
    process.stderr.write(`${outcome.action === "forbidden" || outcome.action === "disabled" || outcome.action === "anonymous" ? yellow(said) : dim(said)}\n`);
  } catch (error) {
    process.stderr.write(`${yellow("issue:")} ${visibleControls((error as Error).message)}\n`);
  }
  return EXIT_CLEAN;
}

/**
 * The lockfile as the job names it: relative to the project, with forward slashes, so the same lock
 * is the same issue on every runner. A lock outside the project keeps the path it was given.
 */
export function lockName(lockPath: string, projectRoot: string): string {
  const path = relative(projectRoot, lockPath);
  return path === "" || path.startsWith("..") || isAbsolute(path) ? lockPath : path.split(sep).join("/");
}

function describe(outcome: IssueOutcome, target: IssueTarget, ref: string): string {
  const named = (label: string, url?: string) => (url ? `${label} (${visibleControls(url)})` : label);
  const branch = visibleControls(ref);
  switch (outcome.action) {
    case "opened":
      return `issue: opened ${named(outcome.label, outcome.url)} for drift on ${branch}.`;
    case "updated":
      return `issue: updated ${named(outcome.label, outcome.url)}: the findings changed.`;
    case "refreshed":
      return `issue: refreshed ${named(outcome.label, outcome.url)}; the findings are the same.`;
    case "unchanged":
      return `issue: ${named(outcome.label, outcome.url)} is open and still current.`;
    case "closed":
      return `issue: closed ${named(outcome.label, outcome.url)}: the servers match the lock again.`;
    case "none":
      return `issue: nothing to report on ${branch}, and no issue open.`;
    case "disabled":
      return "issue: issues are turned off for this repository.";
    case "anonymous":
      return "issue: could not tell which account the token belongs to, so no issue was touched: one this token did not open could be somebody else's.";
    case "forbidden":
      return target.host === "gitlab"
        ? "issue: NULLADRIFT_GITLAB_TOKEN cannot write issues; it needs the api scope and at least the Reporter role."
        : "issue: the token cannot write issues. In GitHub Actions, give the job `issues: write`; elsewhere, NULLADRIFT_GITHUB_TOKEN needs Issues: read and write.";
  }
}
