/** Machine-readable output. The shape is part of the CLI's contract. */
import { INVISIBLE_CHARACTERS } from "@nulladrift/core";
import { VERSION } from "../lib/version";
import { instructionPassages } from "../instructions/scan";
import type { ExitCode } from "../lib/exit";
import type { AuditReport } from "./types";
import { failingAdvisories } from "./advisories";

/*
 * What `JSON.stringify` writes as it is, and a terminal or a viewer does not show as it is: DEL
 * and the C1 controls, the line and paragraph separators, and every character that changes what
 * a line appears to say (see INVISIBLE_CHARACTERS). It escapes the C0 controls and nothing else,
 * so `check --json` piped to a terminal carried a server's 8-bit CSI (U+009B) and right-to-left
 * overrides straight through: 41 of each from one hostile server, where the readable report had
 * none. Found in a security review.
 */
const RAW_IN_JSON = new RegExp(`[\\u007F-\\u009F\\u2028\\u2029${INVISIBLE_CHARACTERS}]`, "gu");

/**
 * JSON text with those characters written as `\uXXXX` escapes instead. Only ever inside a string
 * literal, since everything else `JSON.stringify` writes is ASCII, so a parser reads back exactly
 * the value that was serialised; only what reaches a screen changes. A character outside the
 * Basic Multilingual Plane becomes its surrogate pair, which is how JSON escapes one.
 */
export function escapeInvisibleJson(json: string): string {
  return json.replace(RAW_IN_JSON, (character) => {
    let escaped = "";
    for (let unit = 0; unit < character.length; unit += 1) escaped += `\\u${character.charCodeAt(unit).toString(16).padStart(4, "0")}`;
    return escaped;
  });
}

export function renderJsonReport(report: AuditReport, exitCode: ExitCode): string {
  const text = JSON.stringify(
    {
      schema: 1,
      tool: { name: "nulladrift", version: VERSION },
      lockfile: report.lockPath,
      serversChecked: report.serversChecked,
      pluginsChecked: report.pluginsChecked ?? 0,
      exitCode,
      summary: {
        drifted: new Set(report.changes.map((change) => change.server)).size,
        changes: report.changes.length,
        unreachable: report.unreachable.length,
        /*
         * Counted separately from `changes` because it is not part of the verdict. A consumer
         * that gates on this field is gating on a regex, which is the thing this must never be.
         */
        steering: (report.steering ?? []).reduce((sum, server) => sum + server.signals.length, 0),
        /** Unlike steering, these DO decide the exit code. */
        violations: (report.violations ?? []).length,
        /** Answered, but what they run could not be established. Never part of the verdict. */
        unverified: (report.unverified ?? []).length,
        /** Read, but not in full. Part of the verdict (exit 2) unless --allow-partial. */
        partial: (report.partial ?? []).length,
        /** Serve lists they do not declare. Pinned and compared like the rest; never part of the verdict. */
        undeclared: (report.undeclared ?? []).length,
        /** Name no exact version, so they run whatever their registry published last. Never part of the verdict. */
        floating: (report.floating ?? []).length,
        /** Pinned to an exact npm or PyPI release whose dependencies resolve at launch. Never part of the verdict. */
        floatingDependencies: (report.floatingDependencies ?? []).length,
        /** Passages in the skill and instruction files committed here, listed or not. Never part of the verdict, like `steering`. */
        instructionSteering: instructionPassages(report.instructionFiles),
        /** Known advisories for the pinned releases, less those the lock ignores. Part of the verdict only as `advisoriesFailing` counts. */
        advisories: (report.advisories?.found ?? []).filter((advisory) => advisory.ignored === undefined).length,
        /** Advisories at or above policy.advisories.failOn, not ignored. These DO decide the exit code, like `violations`. */
        advisoriesFailing: failingAdvisories(report.advisories).length,
      },
      changes: report.changes.map((change) => ({
        kind: change.kind,
        severity: change.severity,
        server: change.server,
        member: change.member,
        summary: change.summary,
        before: change.before,
        after: change.after,
      })),
      unreachable: report.unreachable,
      /** Text that began addressing the model since the lock was approved. Reported, never gated. */
      steering: report.steering ?? [],
      violations: report.violations ?? [],
      unverified: report.unverified ?? [],
      /** Why each unverified server is, where there is more to say than that a registry did not answer. */
      unverifiedReasons: report.unverifiedReasons ?? {},
      partial: report.partial ?? [],
      undeclared: report.undeclared ?? [],
      /** Servers whose config names no exact version: server, ecosystem, name, asked, and exact when this run found the release that runs. Never part of the verdict. */
      floating: report.floating ?? [],
      /** Servers pinned to an exact release whose dependencies resolve at launch: server, ecosystem, name, version, dependencies. Never part of the verdict. */
      floatingDependencies: report.floatingDependencies ?? [],
      /** What each plugin's pin leaves out, by plugin. Never part of the verdict. */
      pluginGaps: report.pluginGaps ?? {},
      /** Servers a plugin brings that run code from the plugin, which its files pin: server, reason. Never started, and never part of the verdict. */
      pluginCodeServers: report.pluginCodeServers ?? [],
      /** The steering scan over the skill and instruction files committed here: read, steering, notRead, stopped. Never part of the verdict. */
      instructionFiles: report.instructionFiles ?? { read: 0, steering: [], notRead: [] },
      /** Content from outside the repository the project names and the lock does not pin: zedExtensions, geminiRemoteAgents, skillsLock, notRead, stopped. Never part of the verdict. */
      outsideSources: report.outsideSources ?? { zedExtensions: [], geminiRemoteAgents: [], notRead: [] },
      /** Known advisories for the exact npm and PyPI releases the servers run, from osv.dev: status, reason, source, lookedUp, failOn, found, notLookedUp. A lookup that did not finish (`not-checked`) never decides the exit code. */
      ...(report.advisories === undefined ? {} : { advisories: report.advisories }),
    },
    null,
    2,
  );
  return `${escapeInvisibleJson(text)}\n`;
}
