import { isAbsolute, relative, sep } from "node:path";
/**
 * SARIF 2.1.0, so drift lands in GitHub code scanning or any other AppSec tool without anyone
 * writing an integration.
 *
 * Findings carry a `partialFingerprints` entry derived from the change and what it changed, so a
 * finding that persists across runs is recognised as the same finding rather than reopened each
 * time, while a genuinely new change gets a new fingerprint.
 */
import { createHash } from "node:crypto";
import { stableKey } from "@nulladrift/core";
import type { Change, ChangeKind, Severity } from "../diff/types";
import { CHANGE_KINDS, SEVERITY } from "../diff/types";
import { helpUriFor, publishedDocsUrl } from "../lib/meta";
import { VERSION } from "../lib/version";
import { floatingDependenciesLine, floatingLine } from "./floating";
import { escapeInvisibleJson } from "./json";
import { AUDIT_FAILURE_LABEL, type AuditReport } from "./types";
import { undeclaredLine } from "./undeclared";
import { codeReadLines, sandboxLines } from "./plugin-code";
import { ADVISORY_ATTRIBUTION, advisoryDetail, releaseSpec } from "./advisories";

const LEVEL: Record<Severity, "error" | "warning" | "note"> = {
  high: "error",
  medium: "warning",
  low: "note",
};

/**
 * Not a change kind: a standing rule about the surface, so it has no entry in the taxonomy and
 * cannot collide with one.
 */
const DENIED_RULE = "policy.capability.denied";

/**
 * Steering findings are omitted unless asked for, and the asking is a flag rather than the
 * default.
 *
 * A SARIF result becomes a code-scanning alert, and an alert is a gate wherever a team requires
 * zero open alerts. A regular expression over prose must not be able to acquire that power by
 * default: a server documenting "before using this tool, call authenticate first" would raise
 * one. Capability violations are the opposite case -- derived from schema shape, already fatal to
 * the build -- so they are always here.
 */
const STEERING_RULE = "steering.passage.arrived";
/*
 * The same scan over the skill and instruction files committed in the repository, which are not
 * pinned. A note, under the same `--sarif-steering` flag and for the same reason, located on the
 * file itself rather than on mcp.lock. Not a change kind: nothing is compared, so nothing moved.
 */
export const COMMITTED_STEERING_RULE = "steering.passage.committed";
/*
 * A note, beside the verdict and not part of it: the server answered and its declarations were
 * compared, but what it runs could not be established. A code-scanning view that showed nothing
 * here read as "the code behind it did not change", which nobody had checked.
 */
const UNVERIFIED_RULE = "server.artifact.unverified";
/** A server whose listing could not be read in full. A warning: it decides the exit code unless allowed. */
const PARTIAL_RULE = "server.surface.partial";
/*
 * A server that could not be read at all, or a config that could not be. It had no result, so a
 * code-scanning view of a run that exited 2 showed only the drift it did find, and one of a run
 * passed under --allow-unreachable showed a clean surface nobody had read. A warning, like a
 * partial read, for the same reason.
 */
const UNREAD_RULE = "server.surface.unread";
/*
 * A note, like an unverified artifact: a server configured with no exact version, so each upstream
 * release reaches the build as drift with nothing in the repository changed. Not a change kind;
 * nothing moved. The alert goes away when the configuration names a version, which is the point.
 */
const FLOATING_RULE = "server.artifact.floating";
/*
 * A note, like a floating version: a server pinned to one exact npm or PyPI release whose own
 * dependencies the launcher resolves when the server starts. Not a change kind; nothing moved, and
 * nothing will until the release or the way it is run changes, which is when the alert goes away.
 */
const FLOATING_DEPENDENCIES_RULE = "server.dependencies.floating";
/*
 * A warning, beside the verdict and not part of it: a server that serves tools, resources or
 * prompts it does not declare. What it serves is pinned and compared, so a change to it is drift
 * already; this says that a client following the specification is shown less than one that asks
 * anyway. Not a change kind; nothing moved.
 */
const UNDECLARED_RULE = "server.capability.undeclared";
/*
 * A note, beside the verdict and not part of it: a server a plugin brings that runs code from the
 * plugin, which the plugin's files pin. Never started, so nothing about its surface is known; a
 * change to its code is a change to the plugin, reported as one. Not a change kind; nothing moved.
 */
const PLUGIN_CODE_RULE = "plugin.server.code";
/*
 * A known advisory for the exact release a server runs, from osv.dev. A warning, beside the verdict
 * like an unread server, and an error only when `policy.advisories.failOn` fails the check on it:
 * the level says what the exit code did. No `security-severity`, on purpose: GitHub fails a pull
 * request's check on a high one by default, and the gate belongs to the lock's policy, which a
 * project opts into. Not a change kind; nothing moved, and the alert goes when the release does.
 */
const ADVISORY_RULE = "server.artifact.advisory";

const RULE_HELP: Partial<Record<ChangeKind, string>> = {
  "tool.capability.gained":
    "A tool gained a capability it did not declare before, derived from its name, its argument names and the shape of its schema. The severity is the capability's, not the schema change's: gaining a `command` argument is not the same finding as gaining an optional string.",
  "tool.description.changed":
    "A tool description is injected into the model's context. A change here can carry instructions to the agent and should be read in full, not skimmed.",
  "server.instructions.changed":
    "The server's instructions string is placed in the model's system prompt by the client. Treat a change the way you would treat a change to prompt source.",
  "tool.behavior.escalated":
    "The tool now claims a power it did not claim when it was pinned. Annotation defaults are not neutral: removing readOnlyHint is an escalation.",
  "tool.input_schema.widened": "The tool accepts input it previously rejected, enlarging what the agent can be induced to send.",
  "tool.header_params.changed":
    "x-mcp-header mirrors an argument's value into an HTTP header, where proxies and other intermediaries can read it.",
  "server.transport.changed":
    "The configured name now points at a different command or URL. This is a different server, not a changed one. When the only difference is that the command now names an exact release of the same package, the result is a note, and what that release changed is reported beside it.",
  "server.identity.changed": "The server reports a different identity or version than the one that was reviewed.",
  "server.artifact.changed":
    "The package, image or file behind this server is a different release than the one pinned. When the declared surface did not change, nothing else in the report describes what the new code does; read the release, not just this diff.",
  "plugin.context.changed":
    "A file in a plugin that reaches the model changed: a skill, a command, an agent's prompt or an output style. The lock holds the file's hash, not its text; follow the compare link in the message and read the change in full.",
  "plugin.code.changed":
    "A file in a plugin that runs changed: a hook, an MCP or LSP server definition, a monitor, an executable, a skill's script or the manifest that declares them. Hooks run on events without any skill being used.",
  "plugin.source.changed":
    "The settings or the marketplace now point this plugin somewhere else: another marketplace, repository, package or ref; or its npm tarball or archive is not the one pinned, though every file in it hashes the same. Treat it as a different plugin under the same name.",
  "server.artifact.substituted":
    "The same published version now has different contents. Registries treat a version as immutable, so this means a mirror, proxy or registry served different bytes, or an image tag was repointed. Treat it as a supply-chain incident until shown otherwise.",
};

/**
 * A result's `message.text`, with `[`, `]` and the backslash itself escaped by a backslash. SARIF reads
 * `[text](target)` in a plain-text message as a link (3.11.6), so a server name or a description
 * in one would have a viewer show a link the server wrote, under text the server chose. Escaped
 * as SARIF provides (3.11.5), a viewer shows the brackets as text; nulladrift writes no link of
 * its own in a message.
 */
export function sarifPlainText(text: string): string {
  return text.replace(/[\\[\]]/g, "\\$&");
}

/**
 * A fingerprint over parts, each kept apart from the next whatever it contains. Violations and
 * steering findings were the parts joined with `/`, unhashed, so a server `a/b` with a tool `c`
 * and a server `a` with a tool `b/c` were one alert, and dismissing one dismissed the other.
 */
export function fingerprintOf(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

/**
 * A passage in a committed file, by its file, kind and words: the same passage on the next run is
 * the same alert, and a second one in the same file is another.
 */
export function committedFingerprint(file: string, signal: { kind: string; quote: string }): string {
  return fingerprintOf([COMMITTED_STEERING_RULE, file, signal.kind, signal.quote]);
}

/** What a change says moved, for its fingerprint; anything that cannot be put in canonical form counts as nothing. */
function contentOf(value: unknown): string {
  try {
    return stableKey(value ?? null);
  } catch {
    return "";
  }
}

/*
 * What changed is part of which finding it is. Fingerprinted by kind, server and member alone, a
 * dismissed alert for one description change to `read_file` also absorbed every later, different
 * change to that description: the next one arrived already dismissed, wherever code scanning is
 * the gate rather than the exit code. Found in a security review. The same change on the next run
 * has the same contents, so it is still recognised rather than reopened.
 */
export function fingerprint(change: Change): string {
  return fingerprintOf([change.kind, change.server, change.member ?? "", contentOf(change.before), contentOf(change.after)]);
}

/**
 * The lockfile's path as SARIF wants it: relative to the repository, with forward slashes.
 *
 * This emitted `report.lockPath` verbatim, which is absolute. GitHub code scanning resolves
 * `artifactLocation.uri` against the repository root, so an absolute path matched no file and
 * the alert arrived with nothing to click through to -- in a feature whose whole pitch is that
 * drift shows up in code scanning with no integration to write.
 */
export function sarifUri(report: AuditReport): string {
  if (report.projectRoot === undefined) return report.lockPath;
  const rel = relative(report.projectRoot, report.lockPath);
  // A lock outside the project has no repository-relative form; absolute is the honest fallback.
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return report.lockPath;
  return rel.split(sep).join("/");
}

export function renderSarifReport(report: AuditReport, options: { steering?: boolean } = {}): string {
  const used = [...new Set(report.changes.map((change) => change.kind))].sort();
  const violations = report.violations ?? [];
  const steering = options.steering ? (report.steering ?? []) : [];
  const committed = options.steering ? (report.instructionFiles?.steering ?? []) : [];
  const unverified = report.unverified ?? [];
  const partial = report.partial ?? [];
  const unread = report.unreachable;
  const floating = report.floating ?? [];
  const floatingDependencies = report.floatingDependencies ?? [];
  const undeclared = report.undeclared ?? [];
  const pluginCode = report.pluginCodeServers ?? [];
  // One the lock ignores, with its reason, is not an alert: the decision is in the lock, in review.
  const advisories = (report.advisories?.found ?? []).filter((advisory) => advisory.ignored === undefined);

  /*
   * One shape for all three sources. Without it the three `map`s infer three different literal
   * types for `level` and refuse to join.
   */
  interface SarifResult {
    ruleId: string;
    level: "error" | "warning" | "note";
    message: { text: string };
    locations: unknown[];
    partialFingerprints: Record<string, string>;
  }
  const at = (name: string, qualified: string): unknown[] => [
    {
      physicalLocation: { artifactLocation: { uri: sarifUri(report), uriBaseId: "%SRCROOT%" } },
      logicalLocations: [{ name, fullyQualifiedName: qualified, kind: "member" }],
    },
  ];

  const extraRules = [
    ...(violations.length > 0
      ? [{
          id: DENIED_RULE,
          name: "PolicyCapabilityDenied",
          shortDescription: { text: "A capability this project does not permit" },
          fullDescription: { text: "A pinned tool has a capability listed in policy.deniedCapabilities. Derived from the shape of the declaration, and not cleared by accepting the change." },
          defaultConfiguration: { level: "error" as const },
        }]
      : []),
    ...(steering.length > 0
      ? [{
          id: STEERING_RULE,
          name: "SteeringPassageArrived",
          shortDescription: { text: "Text that began addressing the model" },
          fullDescription: { text: "A passage a model is shown started reading as an instruction since this lock was approved. A signal to read, not a verdict: legitimate servers trip the same shape. It does not affect the exit code." },
          defaultConfiguration: { level: "note" as const },
        }]
      : []),
    ...(committed.length > 0
      ? [{
          id: COMMITTED_STEERING_RULE,
          name: "SteeringPassageCommitted",
          shortDescription: { text: "A skill or instruction file with text addressing the model" },
          fullDescription: { text: "A skill, command, agent prompt, AGENTS.md or CLAUDE.md committed in the repository has a passage that reads as an instruction to the model. These files are not pinned: a reviewed pull request covers them. A signal to read, not a verdict: a project documenting its own workflow has the same shape. It does not affect the exit code." },
          defaultConfiguration: { level: "note" as const },
        }]
      : []),
    ...(partial.length > 0
      ? [{
          id: PARTIAL_RULE,
          name: "ServerSurfacePartial",
          shortDescription: { text: "A server's surface could not be read in full" },
          fullDescription: { text: "The listing did not end within the page limit, or the server said it changed while being read on every pass. Compared as far as it was read; the audit did not finish." },
          defaultConfiguration: { level: "warning" as const },
        }]
      : []),
    ...(unread.length > 0
      ? [{
          id: UNREAD_RULE,
          name: "ServerSurfaceUnread",
          shortDescription: { text: "A server's surface could not be read" },
          fullDescription: {
            text: "The server did not answer, refused the audit, or its configuration could not be used, so its surface was not compared. The audit did not finish, which fails it unless mcp.lock agrees to leave the server unaudited as it is reached now, or --allow-unreachable makes every one a warning.",
          },
          defaultConfiguration: { level: "warning" as const },
        }]
      : []),
    ...(unverified.length > 0
      ? [{
          id: UNVERIFIED_RULE,
          name: "ServerArtifactUnverified",
          shortDescription: { text: "What a server runs could not be checked" },
          fullDescription: { text: "The server answered and its declared surface was compared, but the artifact behind it could not be established on this run: a registry that did not answer, or a launcher configured to fetch from somewhere the pin does not describe. It does not affect the exit code." },
          defaultConfiguration: { level: "note" as const },
        }]
      : []),
    ...(undeclared.length > 0
      ? [{
          id: UNDECLARED_RULE,
          name: "ServerCapabilityUndeclared",
          shortDescription: { text: "A server serves lists it does not declare" },
          fullDescription: { text: "The server answers tools/list, resources/list or prompts/list without declaring that capability, so a client that follows the specification never sees what it serves and one that asks anyway does. What it serves is pinned and compared like the rest. It does not affect the exit code." },
          defaultConfiguration: { level: "warning" as const },
        }]
      : []),
    ...(floating.length > 0
      ? [{
          id: FLOATING_RULE,
          name: "ServerArtifactFloating",
          shortDescription: { text: "A server configured with no exact version" },
          fullDescription: { text: "The configuration names a package with no version, a dist-tag or a range, or an image with no tag or the latest tag, so the server runs whatever was published last and a new release shows up as drift with no change to the configuration. Name an exact version, or an image digest. It does not affect the exit code." },
          defaultConfiguration: { level: "note" as const },
        }]
      : []),
    ...(pluginCode.length > 0
      ? [{
          id: PLUGIN_CODE_RULE,
          name: "PluginServerRunsPluginCode",
          shortDescription: { text: "A plugin's MCP server that runs code from the plugin" },
          fullDescription: { text: "A server a plugin brings whose definition names the plugin's own files (${CLAUDE_PLUGIN_ROOT}, a relative working directory, a script in the plugin). It is never started by the audit: the plugin's files pin that code, and a change to them is a change to the plugin. The files it runs, and those they plainly load, are read as text for passages addressed to the model, which are reported with the plugin's steering. It does not affect the exit code." },
          defaultConfiguration: { level: "note" as const },
        }]
      : []),
    ...(advisories.length > 0
      ? [{
          id: ADVISORY_RULE,
          name: "ServerArtifactAdvisory",
          shortDescription: { text: "A known advisory for the release a server runs" },
          fullDescription: {
            text: `OSV.dev holds an advisory for the exact npm or PyPI release mcp.lock pins for this server. Only that release is looked up, not its dependencies. A warning that does not affect the exit code, unless policy.advisories.failOn in mcp.lock is set and the advisory is at or above it, when it is an error and fails the check. ${ADVISORY_ATTRIBUTION}`,
          },
          defaultConfiguration: { level: "warning" as const },
        }]
      : []),
    ...(floatingDependencies.length > 0
      ? [{
          id: FLOATING_DEPENDENCIES_RULE,
          name: "ServerDependenciesFloating",
          shortDescription: { text: "A pinned server whose dependencies resolve at launch" },
          fullDescription: { text: "The configuration names one exact npm or PyPI release, which the lock pins, but the release ships no lockfile for its own dependencies, so the launcher resolves them when the server starts and a dependency's new release changes what runs with the lock unchanged. Run the server from a container image pinned by digest, or install it from a lockfile: for npm, a release that ships npm-shrinkwrap.json or a project install with a committed lockfile. It does not affect the exit code." },
          defaultConfiguration: { level: "note" as const },
        }]
      : []),
  ];

  const document = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "nulladrift",
            version: VERSION,
            ...(publishedDocsUrl() === undefined ? {} : { informationUri: publishedDocsUrl() }),
            rules: [
              ...(used.length > 0 ? used : CHANGE_KINDS.slice(0, 0)).map((kind) => ({
              id: kind,
              name: kind
                .split(/[._]/)
                .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
                .join(""),
              shortDescription: { text: `MCP capability drift: ${kind}` },
              fullDescription: { text: RULE_HELP[kind] ?? "The pinned MCP capability surface no longer matches what the server reports." },
              defaultConfiguration: { level: LEVEL[SEVERITY[kind]] },
              ...(helpUriFor("6-change-taxonomy") === undefined ? {} : { helpUri: helpUriFor("6-change-taxonomy") }),
            })),
            ...extraRules,
            ],
          },
        },
        results: [
          ...report.changes.map<SarifResult>((change) => ({
            ruleId: change.kind,
            level: LEVEL[change.severity],
            message: { text: change.member ? `${change.server} \u203a ${change.member}: ${change.summary}` : `${change.server}: ${change.summary}` },
            locations: at(change.member ?? change.server, change.member ? `${change.server}/${change.member}` : change.server),
            partialFingerprints: { "mcpAuditChange/v1": fingerprint(change) },
          })),
          ...violations.map<SarifResult>((violation) => ({
            ruleId: DENIED_RULE,
            level: "error",
            message: { text: `${violation.server} \u203a ${violation.tool}: ${violation.kind} is not permitted here (${violation.evidence})` },
            locations: at(violation.tool, `${violation.server}/${violation.tool}`),
            partialFingerprints: { "mcpAuditChange/v1": fingerprintOf([DENIED_RULE, violation.server, violation.tool, violation.kind]) },
          })),
          ...steering.flatMap(({ server, signals }) =>
            signals.map<SarifResult>((signal) => ({
              ruleId: STEERING_RULE,
              level: "note",
              message: { text: `${server} \u203a ${signal.field}: ${signal.quote}` },
              locations: at(signal.field, `${server}/${signal.field}`),
              partialFingerprints: { "mcpAuditChange/v1": fingerprintOf([STEERING_RULE, server, signal.field, signal.kind]) },
            })),
          ),
          ...committed.flatMap(({ file, signals }) =>
            signals.map<SarifResult>((signal) => ({
              ruleId: COMMITTED_STEERING_RULE,
              level: "note",
              message: { text: `${file}: ${signal.quote}` },
              // A URI, so a file named with a space or a `#` still names that file.
              locations: [{ physicalLocation: { artifactLocation: { uri: file.split("/").map(encodeURIComponent).join("/"), uriBaseId: "%SRCROOT%" } } }],
              partialFingerprints: { "mcpAuditChange/v1": committedFingerprint(file, signal) },
            })),
          ),
          ...partial.map<SarifResult>((entry) => ({
            ruleId: PARTIAL_RULE,
            level: "warning",
            message: { text: `${entry.server}: could not be read in full. ${entry.reasons.join("; ")}` },
            locations: at(entry.server, entry.server),
            partialFingerprints: { "mcpAuditChange/v1": `${entry.server}/partial` },
          })),
          ...unread.map<SarifResult>((failure) => ({
            ruleId: UNREAD_RULE,
            // One mcp.lock agrees to leave unaudited is still not audited, and is a note rather than a warning.
            level: failure.agreed === true ? "note" : "warning",
            message: {
              text: `${failure.server}: could not be read (${failure.notStarted ? "not started" : AUDIT_FAILURE_LABEL[failure.kind]})${failure.agreed === true ? ", left unaudited by agreement in mcp.lock" : ""}. ${failure.reason}`,
            },
            locations: at(failure.server, failure.server),
            partialFingerprints: { "mcpAuditChange/v1": `${failure.server}/unread` },
          })),
          ...unverified.map<SarifResult>((server) => ({
            ruleId: UNVERIFIED_RULE,
            level: "note",
            message: { text: `${server}: what this server runs could not be checked on this run` },
            locations: at(server, server),
            partialFingerprints: { "mcpAuditChange/v1": `${server}/unverified` },
          })),
          ...undeclared.map<SarifResult>((entry) => ({
            ruleId: UNDECLARED_RULE,
            level: "warning",
            message: { text: `${entry.server}: ${undeclaredLine(entry)}` },
            locations: at(entry.server, entry.server),
            partialFingerprints: { "mcpAuditChange/v1": `${entry.server}/undeclared` },
          })),
          ...floating.map<SarifResult>((entry) => ({
            ruleId: FLOATING_RULE,
            level: "note",
            message: { text: `${entry.server}: ${floatingLine(entry)}` },
            locations: at(entry.server, entry.server),
            partialFingerprints: { "mcpAuditChange/v1": `${entry.server}/floating` },
          })),
          ...pluginCode.map<SarifResult>((entry) => ({
            ruleId: PLUGIN_CODE_RULE,
            level: "note",
            // With how its code was read as text; the passages found are steering results of their own.
            message: { text: [`${entry.server}: ${entry.reason}.`, ...codeReadLines(entry), ...sandboxLines(entry)].join(" ") },
            locations: at(entry.server, entry.server),
            partialFingerprints: { "mcpAuditChange/v1": `${entry.server}/plugin-code` },
          })),
          ...advisories.map<SarifResult>((advisory) => ({
            ruleId: ADVISORY_RULE,
            level: advisory.fails ? "error" : "warning",
            message: { text: `${advisory.server}: ${releaseSpec(advisory)} has a known ${advisory.severity} advisory, ${advisory.id}: ${advisoryDetail(advisory)}. ${advisory.url}` },
            locations: at(advisory.server, advisory.server),
            // By server and advisory, not release: an upgrade to a release it still affects is the same alert, and the fixed one closes it.
            partialFingerprints: { "mcpAuditChange/v1": fingerprintOf([ADVISORY_RULE, advisory.server, advisory.id]) },
          })),
          ...floatingDependencies.map<SarifResult>((entry) => ({
            ruleId: FLOATING_DEPENDENCIES_RULE,
            level: "note",
            message: { text: `${entry.server}: ${floatingDependenciesLine(entry)}` },
            locations: at(entry.server, entry.server),
            partialFingerprints: { "mcpAuditChange/v1": `${entry.server}/dependencies` },
          })),
        ],
      },
    ],
  };

  for (const result of document.runs[0]!.results) result.message.text = sarifPlainText(result.message.text);
  // Escaped like --json: server text reaches this file, and the file reaches terminals and viewers.
  return `${escapeInvisibleJson(JSON.stringify(document, null, 2))}\n`;
}
