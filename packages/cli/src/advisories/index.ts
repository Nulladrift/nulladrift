/**
 * Known advisories for the releases the lock pins, for `check` and `review`.
 *
 * Which releases are looked up is decided here, and the rule is about privacy before it is about
 * coverage: a package name is sent to osv.dev only when this run has reason to believe the name is
 * public. The lock does not record which registry a pin was read from, so the run's own reading
 * decides it (`CaptureResult.pinsReadFrom`):
 *
 * - Read on this run from the public registry (registry.npmjs.org, or pypi.org): looked up. The
 *   public registry has just answered for that exact name and version.
 * - Read from another npm registry, a mirror or a private one (`npm_config_registry`): an unscoped
 *   name is looked up, since an unscoped name lives in npm's public namespace; a scoped one is not,
 *   since `@company/...` on a company's registry is how private packages are named.
 * - Read from another Python index (`NULLADRIFT_PYPI_URL`): not looked up. PyPI has no scopes, so a
 *   private package's name looks like any other.
 * - Not read on this run (a pin carried forward because the registry did not answer, or
 *   `--no-provenance`): not looked up, since nothing on this run vouched for the name.
 *
 * A launcher pointed at another registry by the project (`.npmrc`, `@scope:registry`, an index flag
 * or variable) never has a pin to look up: `fetchedElsewhere` keeps it from being pinned at all.
 */
import { judgeAdvisories, type AdvisoryPolicy, type PinnedRelease } from "@nulladrift/core";
import type { CaptureResult } from "../audit";
import { isMcpServer } from "../lock/types";
import { NPM_PUBLIC, PYPI_JSON_API } from "../lock/provenance";
import { canonicalRegistry } from "../lock/source";
import { isPluginName } from "../report/subjects";
import type { AdvisoryCheck, ServerAdvisory } from "../report/types";
import { lookUpAdvisories, releaseKey, type LookupOptions } from "./osv";

/** A release one server runs, to be looked up. */
export interface ServerRelease extends PinnedRelease {
  server: string;
}

/** Why a server's release was not looked up, in a few words: the same in every report. */
export const NOT_LOOKED_UP = {
  remote: "remote server",
  image: "container image",
  file: "local file",
  none: "no npm or PyPI package",
  version: "no exact version pinned",
  unread: "not read from its registry on this run",
  scoped: "scoped package from a registry other than registry.npmjs.org",
  index: "from a package index other than pypi.org",
} as const;

type Capture = Pick<CaptureResult, "lock" | "unaudited" | "unauditedProvenance" | "pinsReadFrom">;

function isPublic(ecosystem: PinnedRelease["ecosystem"], readFrom: string): boolean {
  const registry = canonicalRegistry(readFrom);
  return ecosystem === "npm" ? registry === canonicalRegistry(NPM_PUBLIC) : registry === canonicalRegistry(PYPI_JSON_API);
}

/**
 * The releases to look up, and every other server with why it was not. `only` narrows both to the
 * servers named, for `review`, which asks about the servers it shows and no others.
 */
export function releasesToLookUp(capture: Capture, only?: ReadonlySet<string>): { releases: ServerRelease[]; notLookedUp: Array<{ server: string; reason: string }> } {
  const releases: ServerRelease[] = [];
  const notLookedUp: Array<{ server: string; reason: string }> = [];
  const skip = (server: string, reason: string) => notLookedUp.push({ server, reason });

  const candidates: Array<{ server: string; transport?: string; provenance?: (typeof capture.unauditedProvenance)[string] }> = [];
  for (const [server, subject] of Object.entries(capture.lock.subjects)) {
    // A credential profile runs what its server runs, which is looked up under the server's own name.
    if (!isMcpServer(subject) || subject.credential !== undefined) continue;
    candidates.push({ server, transport: subject.transport.type, ...(subject.provenance ? { provenance: subject.provenance } : {}) });
  }
  // A server that could not be audited still runs something, read before it was started.
  for (const [server, unaudited] of Object.entries(capture.unaudited)) {
    if (Object.hasOwn(capture.lock.subjects, server) || isPluginName(server)) continue;
    const provenance = Object.hasOwn(capture.unauditedProvenance, server) ? capture.unauditedProvenance[server] : undefined;
    if (provenance === undefined && unaudited.transport === undefined) continue;
    candidates.push({ server, ...(unaudited.transport ? { transport: unaudited.transport.type } : {}), ...(provenance ? { provenance } : {}) });
  }

  for (const { server, transport, provenance } of candidates) {
    if (only !== undefined && !only.has(server)) continue;
    if (transport === "http" || transport === "sse") skip(server, NOT_LOOKED_UP.remote);
    else if (provenance === undefined) skip(server, NOT_LOOKED_UP.none);
    else if (provenance.ecosystem === "oci") skip(server, NOT_LOOKED_UP.image);
    else if (provenance.ecosystem === "file") skip(server, NOT_LOOKED_UP.file);
    else if (provenance.version === undefined) skip(server, NOT_LOOKED_UP.version);
    else {
      const ecosystem = provenance.ecosystem;
      const readFrom = Object.hasOwn(capture.pinsReadFrom, server) ? capture.pinsReadFrom[server] : undefined;
      if (readFrom === undefined) skip(server, NOT_LOOKED_UP.unread);
      else if (!isPublic(ecosystem, readFrom) && ecosystem === "pypi") skip(server, NOT_LOOKED_UP.index);
      else if (!isPublic(ecosystem, readFrom) && provenance.name.startsWith("@")) skip(server, NOT_LOOKED_UP.scoped);
      else releases.push({ server, ecosystem, name: provenance.name, version: provenance.version });
    }
  }
  const byServer = (a: { server: string }, b: { server: string }) => (a.server < b.server ? -1 : a.server > b.server ? 1 : 0);
  return { releases: releases.sort(byServer), notLookedUp: notLookedUp.sort(byServer) };
}

/** `NULLADRIFT_ADVISORIES=off` (or `0`, `false`, `no`) turns the lookup off. */
export function advisoriesOffByEnv(env: Record<string, string | undefined> = process.env): boolean {
  const value = env["NULLADRIFT_ADVISORIES"]?.trim().toLowerCase();
  return value === "off" || value === "0" || value === "false" || value === "no";
}

export interface AdviseOptions extends LookupOptions {
  /** The committed lock's `policy.advisories`. */
  policy?: AdvisoryPolicy;
  /** `--no-advisories`. */
  off?: boolean;
  env?: Record<string, string | undefined>;
  /** For `review`: only these servers. */
  only?: ReadonlySet<string>;
  /** For tests: the day an ignore's `expires` is measured against. */
  now?: Date;
}

/**
 * Looks up what the capture pins and judges it by the lock's policy. Turned off by any one of the
 * flag, the variable and the policy. A lookup that fails is reported as not checked, with why, and
 * never fails anything, whatever `failOn` says.
 */
export async function adviseOn(capture: Capture, options: AdviseOptions = {}): Promise<AdvisoryCheck> {
  const failOn = options.policy?.failOn;
  const base = { source: "osv.dev" as const, ...(failOn === undefined ? {} : { failOn }) };
  const off = options.off
    ? "turned off by --no-advisories"
    : advisoriesOffByEnv(options.env)
      ? "turned off by NULLADRIFT_ADVISORIES"
      : options.policy?.lookup === false
        ? "turned off by policy.advisories.lookup in mcp.lock"
        : undefined;
  if (off !== undefined) return { ...base, status: "off", reason: off, lookedUp: 0, found: [], notLookedUp: [] };

  const { releases, notLookedUp } = releasesToLookUp(capture, options.only);
  const looked = await lookUpAdvisories(releases, options);
  if (!looked.ok) return { ...base, status: "not-checked", reason: looked.reason, lookedUp: 0, found: [], notLookedUp };

  const found: ServerAdvisory[] = releases.flatMap((release) =>
    judgeAdvisories(looked.advisories.get(releaseKey(release)) ?? [], options.policy, options.now).map((advisory) => ({
      server: release.server,
      ecosystem: release.ecosystem,
      name: release.name,
      version: release.version,
      ...advisory,
    })),
  );
  return { ...base, status: "checked", lookedUp: new Set(releases.map(releaseKey)).size, found, notLookedUp };
}
