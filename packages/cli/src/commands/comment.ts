/**
 * `nulladrift comment --report <file>`: post a `check --json` report on the pull request.
 *
 * `check --comment` needs a token that can write to the pull request, in the environment of the
 * process that starts every stdio server the pull request configures. Such a server cannot name the
 * token in its config (run credentials are refused), but it can read its parent's environment the
 * way any process of the same user can (`/proc/<ppid>/environ`, `ps eww`). Where the pull request is
 * a fork's, that hands it the token.
 *
 * So the two are split. `check --json` audits, in a step with no write token; this posts the report
 * in a later step, and starts nothing. The report is read strictly: a field this tool does not know,
 * or a value of the wrong kind, refuses the file rather than rendering it, because between the two
 * steps it sat on a disk the audited servers could write to. The comment is the record for the
 * reviewer; the gate is `check`'s exit code.
 */
import { EXIT_CLEAN, EXIT_INCOMPLETE, type ExitCode } from "../lib/exit";
import { red, visibleControls } from "../lib/ui";
import { readCheckReport } from "../report/read";
import type { AuditReport } from "../report/types";
import { postComment } from "./check";

export interface CommentOptions {
  report: string | undefined;
}

export async function runComment(options: CommentOptions): Promise<ExitCode> {
  if (!options.report) {
    process.stderr.write(`${red("comment needs --report <file>: the output of `nulladrift check --json`.")}\n`);
    return EXIT_INCOMPLETE;
  }
  let report: AuditReport;
  try {
    ({ report } = await readCheckReport(options.report));
  } catch (error) {
    process.stderr.write(`${red(`comment: cannot use ${visibleControls(options.report)}:`)} ${visibleControls((error as Error).message)}\n`);
    return EXIT_INCOMPLETE;
  }
  await postComment(report);
  return EXIT_CLEAN;
}
