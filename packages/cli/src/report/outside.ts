/**
 * Content from outside the repository that the project names and `mcp.lock` does not pin, in the
 * readable output of `init` and `check`. Every name, host and reason here is a file's, so a pull
 * request's, and is escaped like any text this tool did not write.
 */
import { bold, dim, truncate, visibleControls, visibleLines, yellow } from "../lib/ui";
import type { GeminiRemoteAgent, OutsideSources } from "../outside/scan";

/** Extensions or agents printed for one file; `--json` lists more. */
const SHOWN = 10;

/** How many files name something, counting `skills-lock.json`: what the heading counts. */
export function outsideSourceFiles(scan: OutsideSources | undefined): number {
  if (scan === undefined) return 0;
  return scan.zedExtensions.length + scan.geminiRemoteAgents.length + (scan.skillsLock !== undefined ? 1 : 0);
}

/** Whether there is anything to say: something named, a file not read, or a scan that stopped. */
export function hasOutsideSources(scan: OutsideSources | undefined): scan is OutsideSources {
  return scan !== undefined && (outsideSourceFiles(scan) > 0 || scan.notRead.length > 0 || scan.stopped !== undefined);
}

/** `research at agents.example.com`, or what is missing said plainly. */
export function remoteAgentPhrase(agent: GeminiRemoteAgent): string {
  const name = agent.name !== undefined ? visibleControls(agent.name) : "(name not read)";
  const host = agent.host !== undefined ? `its card is fetched from ${visibleControls(agent.host)}` : "the host of its agent card could not be read";
  return `${name}: ${host}`;
}

/** The section, or nothing when there is nothing to say, so a project with none of these prints none. */
export function renderOutsideSources(scan: OutsideSources | undefined): string[] {
  if (!hasOutsideSources(scan)) return [];
  const lines: string[] = [];
  const files = outsideSourceFiles(scan);
  if (files > 0) {
    lines.push(yellow(`${files} file(s) here name content from outside the repository that mcp.lock does not pin:`));
    for (const entry of scan.zedExtensions) {
      const total = entry.extensions.length + (entry.more ?? 0);
      const shown = entry.extensions.slice(0, SHOWN).map((name) => truncate(name, 60));
      const more = total - shown.length;
      lines.push(
        `  ${bold(visibleControls(entry.file))}`,
        `      Zed installs ${total} extension(s) by name, each at its latest version, and keeps them updated: ${shown.join(", ")}${more > 0 ? ` +${more} more` : ""}`,
      );
    }
    for (const entry of scan.geminiRemoteAgents) {
      lines.push(`  ${bold(visibleControls(entry.file))}`);
      for (const agent of entry.agents.slice(0, SHOWN)) lines.push(`      Gemini CLI remote agent ${truncate(remoteAgentPhrase(agent), 140)}`);
      const more = Math.max(0, entry.agents.length - SHOWN) + (entry.more ?? 0);
      if (more > 0) lines.push(`      ${dim(`+${more} more remote agent(s)`)}`);
    }
    if (scan.skillsLock !== undefined) {
      lines.push(
        `  ${bold(visibleControls(scan.skillsLock.file))}`,
        `      A lockfile of its own: it pins ${scan.skillsLock.skills} skill(s) by commit and content hash, so it is left to the skills CLI.`,
      );
    }
  }
  if (scan.notRead.length > 0 || scan.stopped !== undefined) {
    lines.push(yellow(files > 0 ? "Not read:" : "Files that can name content from outside the repository, not read:"));
    for (const entry of scan.notRead.slice(0, SHOWN)) lines.push(`  ${visibleControls(entry.file)} ${visibleLines(entry.reason, "      ")}`);
    if (scan.notRead.length > SHOWN) lines.push(`  ${dim(`+${scan.notRead.length - SHOWN} more`)}`);
    if (scan.stopped !== undefined) lines.push(`  ${visibleLines(`The scan ${scan.stopped}`, "      ")}`);
  }
  lines.push(dim("  Reported only: this never changes the exit code, and nothing about it is written to mcp.lock."), "");
  return lines;
}
