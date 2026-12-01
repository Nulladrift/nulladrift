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
import { readFile, stat } from "node:fs/promises";
import { CAPABILITY_KINDS, CAPABILITY_SEVERITIES, CHANGE_KINDS, SEVERITIES, STEERING_KINDS } from "@nulladrift/core";
import { z } from "zod";
import { EXIT_CLEAN, EXIT_INCOMPLETE, type ExitCode } from "../lib/exit";
import { red, visibleControls } from "../lib/ui";
import type { AuditReport } from "../report/types";
import { postComment } from "./check";

/** A report is a few kilobytes, a large one a few megabytes. */
const MAX_REPORT_BYTES = 16 * 1024 * 1024;

const text = z.string().max(100_000);
const reportSchema = z
  .object({
    schema: z.literal(1),
    lockfile: text,
    serversChecked: z.number().int().nonnegative(),
    changes: z.array(
      z.object({
        kind: z.enum(CHANGE_KINDS),
        severity: z.enum(SEVERITIES),
        server: text,
        member: text.optional(),
        summary: text,
        before: z.unknown().optional(),
        after: z.unknown().optional(),
      }),
    ),
    unreachable: z.array(z.object({ server: text, reason: text, kind: z.enum(["auth", "forbidden", "unreachable"]) })),
    steering: z.array(z.object({ server: text, signals: z.array(z.object({ kind: z.enum(STEERING_KINDS), quote: text, field: text })) })),
    violations: z.array(z.object({ server: text, tool: text, kind: z.enum(CAPABILITY_KINDS), severity: z.enum(CAPABILITY_SEVERITIES), evidence: text })),
    unverified: z.array(text),
    partial: z.array(z.object({ server: text, reasons: z.array(text) })),
    undeclared: z.array(z.object({ server: text, lists: z.array(z.enum(["tools", "resources", "prompts"])) })),
  })
  // The rest of what `check --json` writes (tool, exitCode, summary, unverifiedReasons) is not rendered.
  .passthrough();

export interface CommentOptions {
  report: string | undefined;
}

export async function runComment(options: CommentOptions): Promise<ExitCode> {
  if (!options.report) {
    process.stderr.write(`${red("comment needs --report <file>: the output of `nulladrift check --json`.")}\n`);
    return EXIT_INCOMPLETE;
  }
  let parsed: z.infer<typeof reportSchema>;
  try {
    if ((await stat(options.report)).size > MAX_REPORT_BYTES) throw new Error("it is larger than any report check writes");
    const result = reportSchema.safeParse(JSON.parse(await readFile(options.report, "utf8")));
    if (!result.success) throw new Error(`it is not a report check --json wrote (${result.error.issues[0]?.path.join(".") || "root"}: ${result.error.issues[0]?.message})`);
    parsed = result.data;
  } catch (error) {
    process.stderr.write(`${red(`comment: cannot use ${visibleControls(options.report)}:`)} ${visibleControls((error as Error).message)}\n`);
    return EXIT_INCOMPLETE;
  }
  const report: AuditReport = {
    changes: parsed.changes,
    unreachable: parsed.unreachable,
    steering: parsed.steering,
    violations: parsed.violations,
    unverified: parsed.unverified,
    partial: parsed.partial,
    undeclared: parsed.undeclared,
    serversChecked: parsed.serversChecked,
    lockPath: parsed.lockfile,
  } as AuditReport;
  await postComment(report);
  return EXIT_CLEAN;
}
