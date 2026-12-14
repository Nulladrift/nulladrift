/**
 * Reading back a report `check --json` wrote, for the commands that deliver one and start nothing:
 * `comment --report` and `issue --report`.
 *
 * Read strictly. Between the step that audited and the step that delivers, the file sat on a disk
 * the audited servers could write to, so a field this tool does not know, or a value of the wrong
 * kind, refuses the file rather than rendering it.
 */
import { readFile, stat } from "node:fs/promises";
import { ADVISORY_FAIL_LEVELS, ADVISORY_SEVERITIES, advisoryUrl, CAPABILITY_KINDS, CAPABILITY_SEVERITIES, CHANGE_KINDS, isAdvisoryId, isIgnoreDate, SEVERITIES, STEERING_KINDS } from "@nulladrift/core";
import { z } from "zod";
import type { ExitCode } from "../lib/exit";
import type { AuditReport } from "./types";

/** A report is a few kilobytes, a large one a few megabytes. */
const MAX_REPORT_BYTES = 16 * 1024 * 1024;

const text = z.string().max(100_000);
const signal = z.object({ kind: z.enum(STEERING_KINDS), quote: text, field: text });
const advisoryId = z.string().refine(isAdvisoryId, "expected an advisory id");
/*
 * Every field, strictly. The link is checked to be the one this tool builds from the id, so a file
 * edited between the steps cannot send the comment's reader somewhere else under an advisory's name.
 */
const advisory = z
  .object({
    server: text,
    ecosystem: z.enum(["npm", "pypi"]),
    name: text,
    version: text,
    id: advisoryId,
    aliases: z.array(advisoryId).max(100),
    severity: z.enum([...ADVISORY_SEVERITIES, "unrated"]),
    summary: text.optional(),
    fixed: text.optional(),
    url: text,
    ignored: z.object({ reason: text, expires: z.string().refine(isIgnoreDate).optional() }).strict().optional(),
    ignoreExpired: z.string().refine(isIgnoreDate).optional(),
    fails: z.literal(true).optional(),
  })
  .strict()
  .refine((entry) => entry.url === advisoryUrl(entry.id), "an advisory's link is its record on osv.dev");
const advisories = z
  .object({
    status: z.enum(["checked", "off", "not-checked"]),
    reason: text.optional(),
    source: z.literal("osv.dev"),
    lookedUp: z.number().int().nonnegative(),
    failOn: z.enum(ADVISORY_FAIL_LEVELS).optional(),
    found: z.array(advisory),
    notLookedUp: z.array(z.object({ server: text, reason: text }).strict()),
  })
  .strict();

const reportSchema = z
  .object({
    schema: z.literal(1),
    lockfile: text,
    serversChecked: z.number().int().nonnegative(),
    // Absent from a report written before plugins were read.
    pluginsChecked: z.number().int().nonnegative().optional(),
    pluginGaps: z.record(text, z.array(text)).optional(),
    // Absent from a report written before a plugin's servers were read.
    pluginCodeServers: z
      .array(
        z.object({
          server: text,
          reason: text,
          // Absent from a report written before a plugin's code was read as text.
          read: z
            .array(z.object({ file: text, passages: z.number().int().nonnegative(), more: z.number().int().nonnegative().optional(), loadedBy: text.optional(), note: text.optional() }))
            .optional(),
          // Absent from a report written before a plugin's servers could be measured in a sandbox.
          sandbox: z
            .object({ state: z.enum(["measured", "pinned", "held", "not-measured"]), reason: text.optional(), tools: z.number().int().nonnegative().optional() })
            .optional(),
        }),
      )
      .optional(),
    // Every report check has written carries it. Optional here only so `comment`, which never read it, refuses nothing new.
    exitCode: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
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
    unreachable: z.array(
      z.object({
        server: text,
        reason: text,
        kind: z.enum(["auth", "forbidden", "unreachable"]),
        subject: z.literal("plugin").optional(),
        // Absent from a report written before a file that could not be read said it was one.
        file: z.literal(true).optional(),
        notStarted: z.literal(true).optional(),
        // Absent from a report written before an agreement in mcp.lock was enough on its own.
        agreed: z.literal(true).optional(),
      }),
    ),
    steering: z.array(z.object({ server: text, signals: z.array(signal) })),
    violations: z.array(z.object({ server: text, tool: text, kind: z.enum(CAPABILITY_KINDS), severity: z.enum(CAPABILITY_SEVERITIES), evidence: text })),
    unverified: z.array(text),
    partial: z.array(z.object({ server: text, reasons: z.array(text) })),
    undeclared: z.array(z.object({ server: text, lists: z.array(z.enum(["tools", "resources", "prompts"])) })),
    // Absent from a report written before it was in --json.
    floating: z
      .array(z.object({ server: text, ecosystem: z.enum(["npm", "pypi", "oci"]), name: text, asked: text, exact: text.optional() }))
      .optional(),
    // Absent from a report written before it was reported.
    floatingDependencies: z
      .array(z.object({ server: text, ecosystem: z.enum(["npm", "pypi"]), name: text, version: text, dependencies: z.number().int().positive() }))
      .optional(),
    // Absent from a report written before the skill and instruction files were scanned.
    instructionFiles: z
      .object({
        read: z.number().int().nonnegative(),
        steering: z.array(z.object({ file: text, signals: z.array(signal), more: z.number().int().positive().optional() })),
        notRead: z.array(z.object({ file: text, reason: text })),
        stopped: text.optional(),
      })
      .optional(),
    // Absent from a report written before advisories were looked up.
    advisories: advisories.optional(),
    // Absent from a report written before outside content was reported.
    outsideSources: z
      .object({
        zedExtensions: z.array(z.object({ file: text, extensions: z.array(text), more: z.number().int().positive().optional() })),
        geminiRemoteAgents: z.array(
          z.object({ file: text, agents: z.array(z.object({ name: text.optional(), host: text.optional() })), more: z.number().int().positive().optional() }),
        ),
        skillsLock: z.object({ file: text, skills: z.number().int().nonnegative() }).optional(),
        notRead: z.array(z.object({ file: text, reason: text })),
        stopped: text.optional(),
      })
      .optional(),
  })
  // The rest of what `check --json` writes (tool, summary, unverifiedReasons) is not rendered.
  .passthrough();

/** The report, and the exit code `check` recorded in it. Throws, saying why, on a file that is not one. */
export async function readCheckReport(path: string): Promise<{ report: AuditReport; exitCode: ExitCode | undefined }> {
  if ((await stat(path)).size > MAX_REPORT_BYTES) throw new Error("it is larger than any report check writes");
  const result = reportSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
  if (!result.success) throw new Error(`it is not a report check --json wrote (${result.error.issues[0]?.path.join(".") || "root"}: ${result.error.issues[0]?.message})`);
  const parsed = result.data;
  const report = {
    changes: parsed.changes,
    unreachable: parsed.unreachable,
    steering: parsed.steering,
    violations: parsed.violations,
    unverified: parsed.unverified,
    partial: parsed.partial,
    undeclared: parsed.undeclared,
    ...(parsed.floating !== undefined ? { floating: parsed.floating } : {}),
    ...(parsed.floatingDependencies !== undefined ? { floatingDependencies: parsed.floatingDependencies } : {}),
    ...(parsed.instructionFiles !== undefined ? { instructionFiles: parsed.instructionFiles } : {}),
    ...(parsed.outsideSources !== undefined ? { outsideSources: parsed.outsideSources } : {}),
    ...(parsed.advisories !== undefined ? { advisories: parsed.advisories } : {}),
    serversChecked: parsed.serversChecked,
    ...(parsed.pluginsChecked !== undefined ? { pluginsChecked: parsed.pluginsChecked } : {}),
    ...(parsed.pluginGaps !== undefined ? { pluginGaps: parsed.pluginGaps } : {}),
    ...(parsed.pluginCodeServers !== undefined ? { pluginCodeServers: parsed.pluginCodeServers } : {}),
    lockPath: parsed.lockfile,
  } as AuditReport;
  return { report, exitCode: parsed.exitCode };
}
