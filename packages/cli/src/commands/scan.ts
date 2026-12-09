/**
 * `nulladrift scan`: the MCP servers this machine's clients are configured to start, against what
 * `mcp.lock` approves.
 *
 * `check` reads a project's configs in CI. A developer's machine has more: `~/.claude.json`,
 * Cursor's and Windsurf's user files, Claude Desktop, Copilot. Those files are written by more
 * than the developer. In February 2026 a set of npm packages (SANDWORM_MODE) added their own
 * `mcpServers` entries to them on install, and nothing in a project's CI could see it. `scan`
 * reads every config location `check` knows, user files included, and reports each server as
 * approved, unapproved, or approved under its name but defined differently.
 *
 * Nothing is started and nothing leaves the machine: this compares configuration only, the way
 * `check` compares an agreement to leave a server unaudited, after today's redaction on both sides.
 */
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { redactTransport, stableKey } from "@nulladrift/core";
import { discoverServers } from "../config/discover";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE, type ExitCode } from "../lib/exit";
import { bold, dim, green, red, visibleControls, yellow } from "../lib/ui";
import { VERSION } from "../lib/version";
import { lockTransport } from "../lock/build";
import { readLockfile } from "../lock/io";
import type { LockedTransport } from "../lock/types";
import { isPluginServerKey, mcpServers } from "../lock/types";

export interface ScanOptions {
  projectRoot: string;
  lockPath: string;
  configFiles: string[];
  format: "human" | "json" | "sarif";
}

export type ScanStatus = "approved" | "unapproved" | "differs" | "unreadable";

export interface ScanFinding {
  status: ScanStatus;
  name: string;
  client: string;
  file: string;
  /** As the lock would hold it: credentials left out. Absent when the definition could not be read. */
  transport?: LockedTransport;
  /** For `differs`: the approved definition under the same name. For `approved`: the names it is approved as, when not its own. */
  approved?: LockedTransport;
  approvedAs?: string[];
  reason?: string;
}

export interface ScanResult {
  findings: ScanFinding[];
  filesRead: string[];
  problems: Array<{ file: string; reason: string }>;
}

/** What a transport is compared by. Today's redaction is applied, so an older lock holding a credential literally still matches. */
const keyOf = (transport: LockedTransport): string => stableKey(redactTransport(transport));

export async function scanServers(options: Omit<ScanOptions, "format">): Promise<ScanResult> {
  const lock = await readLockfile(options.lockPath, { projectRoot: options.projectRoot });
  const approvedByKey = new Map<string, string[]>();
  const approvedByName = new Map<string, LockedTransport>();
  const approve = (name: string, transport: LockedTransport | undefined) => {
    if (transport === undefined) return;
    approvedByName.set(name, transport);
    const key = keyOf(transport);
    approvedByKey.set(key, [...(approvedByKey.get(key) ?? []), name]);
  };
  // MCP servers only: a plugin is not started from any client's MCP config, so nothing here can match one.
  // Nor a server a plugin brings: it is approved for its plugin, not as a server configured on its own. `policy export`
  // writes its command or URL only because a client's allowlist cannot say which plugin a server came with.
  for (const [name, subject] of mcpServers(lock)) if (subject.source.plugin === undefined) approve(name, subject.transport);
  for (const [name, agreed] of Object.entries(lock.unaudited ?? {})) if (!isPluginServerKey(name)) approve(name, agreed.transport);

  // Every location, user files included: they are what this command is for.
  const discovery = await discoverServers(options.projectRoot, options.configFiles, { userConfigs: true });

  const findings: ScanFinding[] = [];
  const judge = (name: string, source: { client: string; file: string }, transport: LockedTransport | undefined, unreadable?: string) => {
    const base = { name, client: source.client, file: source.file };
    if (transport === undefined) {
      findings.push({ ...base, status: "unreadable", reason: unreadable ?? "how this server is reached could not be read" });
      return;
    }
    const names = approvedByKey.get(keyOf(transport));
    if (names !== undefined) {
      findings.push({ ...base, status: "approved", transport, ...(names.includes(name) ? {} : { approvedAs: names }) });
      return;
    }
    const sameName = approvedByName.get(name);
    if (sameName !== undefined) findings.push({ ...base, status: "differs", transport, approved: redactTransport(sameName) });
    else findings.push({ ...base, status: "unapproved", transport });
  };

  for (const server of discovery.servers) judge(server.name, server.source, lockTransport(server));
  /*
   * A name defined differently in two files runs differently in the two clients that read them,
   * so each definition is judged on its own. `check` refuses to pick one; here neither needs to be.
   */
  for (const conflict of discovery.conflicts) {
    for (const definition of conflict.definitions) judge(conflict.name, definition.server.source, lockTransport(definition.server));
  }
  for (const skipped of discovery.skipped) judge(skipped.serverName, skipped.source ?? { client: "unknown", file: "unknown" }, skipped.transport, skipped.message);

  findings.sort((a, b) => rank(a.status) - rank(b.status) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.file < b.file ? -1 : 1));
  return { findings, filesRead: discovery.filesRead, problems: discovery.problems };
}

function rank(status: ScanStatus): number {
  return { unapproved: 0, differs: 1, unreadable: 2, approved: 3 }[status];
}

function describe(transport: LockedTransport | undefined): string {
  if (transport === undefined) return "";
  return transport.type === "stdio" ? [transport.command, ...(transport.args ?? [])].join(" ") : transport.url;
}

const RULES = [
  { id: "mcp.server.unapproved", text: "An MCP server is configured that the lock does not approve." },
  { id: "mcp.server.differs", text: "An approved MCP server's name is configured to start something else." },
  { id: "mcp.server.unreadable", text: "An MCP server is configured in a way that cannot be compared with the lock." },
] as const;

function sarif(result: ScanResult): unknown {
  /*
   * Files outside the project are reported as `~/...` or absolute. SARIF wants a URI, so those
   * become `file://` URIs; a path inside the project stays relative, which is what code scanning
   * resolves against the repository.
   */
  const uri = (file: string) => {
    const expanded = file.startsWith("~/") ? join(homedir(), file.slice(2)) : file;
    return isAbsolute(expanded) ? pathToFileURL(expanded).href : file;
  };
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "nulladrift",
            version: VERSION,
            informationUri: "https://nulladrift.com",
            rules: RULES.map((rule) => ({ id: rule.id, shortDescription: { text: rule.text } })),
          },
        },
        results: result.findings
          .filter((finding) => finding.status !== "approved")
          .map((finding) => ({
            ruleId: `mcp.server.${finding.status}`,
            level: "error",
            message: {
              text:
                finding.status === "differs"
                  ? `${finding.name} starts \`${describe(finding.transport)}\`; the lock approves \`${describe(finding.approved)}\` under that name`
                  : finding.status === "unreadable"
                    ? `${finding.name}: ${finding.reason ?? "could not be read"}`
                    : `${finding.name} starts \`${describe(finding.transport)}\`, which the lock does not approve`,
            },
            locations: [{ physicalLocation: { artifactLocation: { uri: uri(finding.file) } } }],
          })),
      },
    ],
  };
}

function printHuman(result: ScanResult, lockPath: string): void {
  const counts = (status: ScanStatus) => result.findings.filter((finding) => finding.status === status).length;
  process.stdout.write(`${bold("Scanned")} ${result.filesRead.length} config file(s), ${result.findings.length} server definition(s), against ${visibleControls(lockPath)}\n\n`);
  for (const finding of result.findings) {
    const mark =
      finding.status === "approved" ? green("✓ approved  ") : finding.status === "unapproved" ? red("✗ unapproved") : finding.status === "differs" ? red("✗ differs   ") : yellow("? unreadable");
    const where = dim(visibleControls(finding.file));
    process.stdout.write(`  ${mark} ${bold(visibleControls(finding.name))} ${where}\n`);
    if (finding.status === "unapproved") process.stdout.write(`      starts ${visibleControls(describe(finding.transport))}\n`);
    if (finding.status === "differs") {
      process.stdout.write(`      starts   ${visibleControls(describe(finding.transport))}\n`);
      process.stdout.write(`      approved ${visibleControls(describe(finding.approved))}\n`);
    }
    if (finding.status === "unreadable") process.stdout.write(`      ${visibleControls(finding.reason ?? "")}\n`);
    if (finding.approvedAs !== undefined) process.stdout.write(`      ${dim(`approved as ${finding.approvedAs.map((name) => visibleControls(name)).join(", ")}`)}\n`);
  }
  for (const problem of result.problems) {
    process.stdout.write(`  ${yellow("? cannot read")} ${dim(visibleControls(problem.file))}: ${visibleControls(problem.reason)}\n`);
  }
  process.stdout.write(`\n${counts("unapproved")} unapproved · ${counts("differs")} differ · ${counts("unreadable")} unreadable · ${counts("approved")} approved\n`);
  if (result.problems.length > 0) {
    process.stdout.write(`${yellow("Some config files could not be read, so a server in them could not be checked.")}\n`);
  }
}

export async function runScan(options: ScanOptions): Promise<ExitCode> {
  const result = await scanServers(options);
  if (options.format === "json") process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else if (options.format === "sarif") process.stdout.write(`${JSON.stringify(sarif(result), null, 2)}\n`);
  else printHuman(result, options.lockPath);

  const failing = result.findings.some((finding) => finding.status !== "approved");
  // As for `check`: a scan that could not read everything cannot say the rest is all there is.
  if (result.problems.length > 0) return EXIT_INCOMPLETE;
  return failing ? EXIT_DRIFT : EXIT_CLEAN;
}
