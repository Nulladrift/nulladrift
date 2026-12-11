import type { AdvisoryFailLevel, CapabilityViolation, JudgedAdvisory, ServerSteering } from "@nulladrift/core";
import type { Change } from "../diff/types";
import type { InstructionScan } from "../instructions/scan";
import type { OutsideSources } from "../outside/scan";
import type { FloatingRequest } from "../lock/provenance";
import type { UndeclaredServer } from "./undeclared";
import type { PluginCodeServer } from "../plugins/code";

/**
 * A server whose configuration names a registry package with no exact version. `floating` in
 * `check --json`; the field names are a contract.
 */
export interface FloatingServer extends FloatingRequest {
  server: string;
}

/**
 * A server that names one exact npm or PyPI release, whose own dependencies the launcher resolves
 * when the server starts. `floatingDependencies` in `check --json`; the field names are a contract.
 */
export interface FloatingDependencies {
  server: string;
  ecosystem: "npm" | "pypi";
  /** As the registry names it. */
  name: string;
  /** The release the lock pins. */
  version: string;
  /**
   * How many direct dependencies resolve at launch. npm: those it declares (with optional ones,
   * and peers not marked optional) and does not bundle; none when it ships `npm-shrinkwrap.json`.
   * PyPI: its `Requires-Dist`, less those only an extra installs. Always at least 1.
   */
  dependencies: number;
}

/**
 * One known advisory for the release one server runs, with what the lock's policy makes of it.
 * `advisories.found` in `check --json`; the field names are a contract.
 */
export interface ServerAdvisory extends JudgedAdvisory {
  server: string;
  ecosystem: "npm" | "pypi";
  /** As the registry names it. */
  name: string;
  /** The release the lock pins, exactly as looked up. */
  version: string;
}

/**
 * The advisory lookup on this run: what was looked up on osv.dev, what it found, and what was not
 * looked up and why. `advisories` in `check --json`; the field names are a contract.
 */
export interface AdvisoryCheck {
  /**
   * `checked`: looked up, and `found` is the answer. `off`: turned off, by the flag, the variable or
   * the policy (`reason` says which). `not-checked`: the lookup did not finish (`reason` says why),
   * which never fails anything.
   */
  status: "checked" | "off" | "not-checked";
  reason?: string;
  source: "osv.dev";
  /** How many distinct releases were looked up. */
  lookedUp: number;
  /** `policy.advisories.failOn`, when the lock sets it. */
  failOn?: AdvisoryFailLevel;
  found: ServerAdvisory[];
  notLookedUp: Array<{ server: string; reason: string }>;
}

export interface Unreachable {
  server: string;
  reason: string;
  /**
   * Why the audit did not happen, which decides what the operator should do next.
   *
   * - `auth`        no credential was accepted. Obtain one.
   * - `forbidden`   a credential *was* accepted and this identity is still not permitted.
   *                 Obtaining another one changes nothing; the grant or the resource is wrong.
   * - `unreachable` the server did not answer.
   *
   * None of these mean the server was missing, and none of them are drift.
   */
  kind: "auth" | "forbidden" | "unreachable";
  /**
   * `plugin` for a plugin that could not be pinned, or a settings file read for plugins that could
   * not be read. Absent for a server. `push` sends these in `unreachablePlugins`, not `unreachable`.
   */
  subject?: "plugin";
  /**
   * A file that could not be read, named by its path, rather than a server or plugin: a config file,
   * a settings file read for plugins, or a plugin's file of definitions (or a bundle its mcpServers
   * names by URL, which is not fetched). Nothing in it was read, so
   * there is no server to call new and nothing to agree to: `--allow-unreachable` makes it a warning,
   * and without the flag it leaves the audit unfinished. `push` sends it as `file: true`, so a
   * control plane can tell it from a server that did not say how it is reached and apply the same rule.
   */
  file?: true;
  /**
   * A server a plugin brings that `check` read and did not start, because the lock has not approved
   * the definition it would start: new, or changed upstream since. `review` starts it.
   */
  notStarted?: true;
  /**
   * Set by `check` and `review` on one that `mcp.lock` agrees to leave unaudited, as it is reached
   * or sourced now (`agreedFailure` in audit.ts). Still not audited, and still reported, but it does
   * not leave the audit unfinished. Absent everywhere else, and from `push`, which reads no lock.
   */
  agreed?: true;
}

/** Which of the three it was, in words, wherever a reader is told: the next step differs for each. */
export const AUDIT_FAILURE_LABEL: Record<Unreachable["kind"], string> = {
  auth: "refused the audit",
  forbidden: "accepted the credentials and refused",
  unreachable: "unreachable",
};

export interface AuditReport {
  changes: Change[];
  /**
   * Text that began addressing the model since the lock was approved. Never affects the exit
   * code: it is reported beside the verdict, not as part of it.
   */
  steering?: ServerSteering[];
  /**
   * Capabilities the committed policy forbids, found in the surface as it is. Unlike steering
   * these DO decide the verdict: they are derived from schema shape, not matched against prose.
   */
  violations?: CapabilityViolation[];
  /** Servers we could not reach, or configs we could not resolve. Drives exit code 2. */
  unreachable: Unreachable[];
  /**
   * Known advisories for the exact npm and PyPI releases the servers run, from osv.dev. Beside the
   * verdict unless `policy.advisories.failOn` is set, when an advisory at or above it, not ignored,
   * fails the check like a denied capability. A lookup that did not finish never fails it. Absent
   * from a report written before advisories were looked up.
   */
  advisories?: AdvisoryCheck;
  /**
   * Servers that answered, but whose artifact could not be established on this run.
   *
   * Never affects the exit code. A registry being down is not the server's fault and must not
   * fail a build; but "the code behind it did not change" and "nobody could look" are different
   * statements, and the report should not let one pass for the other.
   */
  unverified?: string[];
  /** Why, for the unverified servers where there is more to say than that a registry did not answer. */
  unverifiedReasons?: Record<string, string[]>;
  /**
   * Servers configured to run whatever release their registry has now, with what to write instead.
   *
   * Never affects the exit code. The drift a new release causes is reported, and fails, as drift;
   * this says why it keeps happening, which is the configuration's doing and not the server's.
   */
  floating?: FloatingServer[];
  /**
   * Servers pinned to an exact npm or PyPI release whose dependencies still resolve at launch.
   *
   * Never affects the exit code, and never drift: it is the same on every run until the release
   * or the way it is run changes. It says what the lock's pin does not cover, and how to cover it.
   */
  floatingDependencies?: FloatingDependencies[];
  /**
   * Passages addressed to the model in the skill and instruction files committed in the project:
   * `AGENTS.md`, `CLAUDE.md`, and the project's skill, command and agent folders. These are not
   * pinned, since a reviewed pull request covers them, so this is everything the scan finds on each
   * run, not what is new. Never affects the exit code, and never written to the lock.
   */
  instructionFiles?: InstructionScan;
  /**
   * Content from outside the repository that the project's committed files name and the lock does
   * not pin: Zed's dev container extensions, Gemini CLI's remote subagents, and a `skills-lock.json`
   * (a lockfile of its own, counted and left alone). Never affects the exit code, and never written
   * to the lock.
   */
  outsideSources?: OutsideSources;
  /**
   * Servers read, but not in full, and why. Fails the audit (exit 2) unless `--allow-partial`,
   * since a clean comparison against part of a surface says nothing about the rest of it.
   */
  partial?: Array<{ server: string; reasons: string[] }>;
  /**
   * Servers that serve tools, resources or prompts without declaring the capability. What they
   * serve is pinned and compared like the rest, so this never affects the exit code.
   */
  undeclared?: UndeclaredServer[];
  serversChecked: number;
  /** Plugins read and compared on this run. Absent in a report from before plugins were read. */
  pluginsChecked?: number;
  /**
   * What each plugin's pin does not cover, by plugin: a submodule pinned by its commit, a link out
   * of the plugin, a command never run. Never affects the exit code.
   */
  pluginGaps?: Record<string, string[]>;
  /**
   * Servers a plugin brings that run code from the plugin, with why: never started, since the
   * plugin's files pin that code. With how that code was read as text for passages to the model,
   * which are listed with the plugin's steering. Information only; never affects the exit code.
   */
  pluginCodeServers?: PluginCodeServer[];
  lockPath: string;
  /**
   * The project the audit ran in. SARIF locations have to be expressed relative to it: GitHub
   * code scanning resolves `artifactLocation.uri` against the repository root, and an absolute
   * path like `/Users/someone/work/repo/mcp.lock` resolves to nothing, so the alert arrives with
   * no file attached to it.
   */
  projectRoot?: string;
  /** Every server read on this run, by name: the test cases a JUnit report lists, passed or not. */
  servers?: string[];
  /** Where each server's entry starts in mcp.lock, 1-based, for reports that point at a line. */
  lockLines?: Record<string, number>;
}
