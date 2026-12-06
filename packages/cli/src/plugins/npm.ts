/**
 * A plugin published to npm: the registry's tarball for one exact version, checked against the
 * `dist.integrity` the registry states for it, and read without running anything. Claude Code
 * fetches it without install scripts too.
 *
 * A range is not resolved here. The registry answers a version or a dist-tag and not a range, and a
 * range resolved by a semver implementation that might disagree with npm's would pin a version
 * nobody installs (the same reason `provenance.ts` gives). A plugin whose entry asks for a range is
 * one that cannot be pinned, and says what to write instead.
 */
import { createHash } from "node:crypto";
import { NPM_EXACT, NPM_TAG, resolverNpmRegistry, splitNpmSpec } from "../lock/provenance";
import type { LockedPluginOrigin } from "../lock/types";
import { sanitizeUrl } from "@nulladrift/core";
import { tarballEntries } from "./archives";
import { download, DownloadError } from "./http";
import { MAX_PLUGIN_BYTES, type TreeEntry } from "./tree";

export class NpmError extends Error {}

const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

/** Whether downloaded bytes are the ones `dist.integrity` (or a legacy `shasum`) names. */
function verify(bytes: Buffer, integrity: string): boolean {
  const sri = /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/=]+)$/.exec(integrity);
  if (sri) return createHash(sri[1]!).update(bytes).digest("base64") === sri[2];
  const sha1 = /^sha1:([0-9a-f]{40})$/.exec(integrity);
  if (sha1) return createHash("sha1").update(bytes).digest("hex") === sha1[1];
  return false;
}

export interface NpmSource {
  package?: unknown;
  version?: unknown;
  registry?: unknown;
}

export async function npmPlugin(source: NpmSource, options: { timeoutMs: number; allowLocal?: boolean }): Promise<{ entries: TreeEntry[]; origin: LockedPluginOrigin }> {
  if (typeof source.package !== "string" || source.package.length === 0) throw new NpmError("names no npm package");
  const spec = source.package;
  const http = { timeoutMs: options.timeoutMs, ...(options.allowLocal ? { allowLocal: true } : {}) };

  // A link to the tarball itself: pinned by the bytes that came back.
  if (/^https?:\/\//i.test(spec)) {
    const bytes = await download(spec, { ...http, maxBytes: MAX_PLUGIN_BYTES });
    return {
      entries: tarballEntries(bytes),
      origin: { type: "npm", url: sanitizeUrl(spec), sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}` },
    };
  }
  if (/^(?:git\+|git:|github:|file:|npm:)/i.test(spec) || spec.includes("..")) {
    throw new NpmError(`names ${JSON.stringify(spec)}, which Claude Code refuses as an npm package: a git address, a folder or an alias`);
  }
  const parsed = splitNpmSpec(spec);
  if (!parsed) throw new NpmError(`names ${JSON.stringify(spec)}, which is not an npm package name`);
  const asked = typeof source.version === "string" && source.version.length > 0 ? source.version : parsed.requested;
  const wanted = asked ?? "latest";
  if (!NPM_EXACT.test(wanted) && !NPM_TAG.test(wanted)) {
    throw new NpmError(`asks npm for the range ${JSON.stringify(wanted)}, which moves whenever a matching release is published; give the marketplace entry an exact version`);
  }

  let registry: string;
  if (typeof source.registry === "string" && source.registry.length > 0) {
    registry = source.registry.replace(/\/+$/, "");
  } else {
    // The registry the person running the audit uses, as for a server's package.
    registry = resolverNpmRegistry();
  }

  let document: { version?: unknown; dist?: { tarball?: unknown; integrity?: unknown; shasum?: unknown } };
  try {
    const body = await download(`${registry}/${parsed.name.replaceAll("/", "%2F")}/${encodeURIComponent(wanted)}`, { ...http, maxBytes: MAX_DOCUMENT_BYTES, headers: { accept: "application/json" } });
    document = JSON.parse(body.toString("utf8")) as typeof document;
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    throw new NpmError(`the registry's answer for ${parsed.name}@${wanted} is not JSON`);
  }
  if (typeof document.version !== "string" || typeof document.dist?.tarball !== "string") {
    throw new NpmError(`the registry has no ${parsed.name}@${wanted}`);
  }
  const integrity =
    typeof document.dist.integrity === "string" ? document.dist.integrity : typeof document.dist.shasum === "string" ? `sha1:${document.dist.shasum}` : undefined;
  const bytes = await download(document.dist.tarball, { ...http, maxBytes: MAX_PLUGIN_BYTES });
  if (integrity !== undefined && !verify(bytes, integrity)) {
    throw new NpmError(`the tarball for ${parsed.name}@${document.version} does not match the integrity the registry states for it`);
  }
  return {
    entries: tarballEntries(bytes),
    origin: {
      type: "npm",
      package: parsed.name,
      ...(asked !== undefined ? { requested: asked } : {}),
      version: document.version,
      ...(integrity !== undefined ? { integrity } : {}),
    },
  };
}
