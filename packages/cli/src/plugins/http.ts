/**
 * Downloading a marketplace file, an npm tarball or a plugin archive, as Claude Code would and no
 * further.
 *
 * Every address here comes from a settings file or a marketplace, so from a pull request or from a
 * third party. The rules are Claude Code's own for these downloads: HTTPS only, no loopback,
 * link-local or cloud-metadata host (checked on the address the name resolves to, at connect time,
 * so a name cannot resolve one way for the check and another for the request), at most five
 * redirects, each held to the same rules, and a size and a time limit. Headers a settings file
 * attaches go to the origin they were written for and never follow a redirect off it.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { USER_AGENT } from "../lib/version";

export class DownloadError extends Error {}

export interface DownloadOptions {
  maxBytes: number;
  timeoutMs: number;
  headers?: Record<string, string>;
  /** Plain HTTP to a loopback address. Tests only: see `localSourcesAllowed`. */
  allowLocal?: boolean;
}

const MAX_REDIRECTS = 5;

/**
 * An IPv4-mapped IPv6 address as the IPv4 address it reaches, in either spelling: `::ffff:127.0.0.1`,
 * or `::ffff:7f00:1`, which is how `new URL` writes the first one. Reading only the dotted form let
 * `https://[::ffff:127.0.0.1]/` through, because the URL had already rewritten it in hex, and Node
 * connects to an address literal without the guarded lookup.
 */
function mappedV4(address: string): string | undefined {
  const lower = address.toLowerCase();
  if (!lower.startsWith("::ffff:")) return undefined;
  const rest = lower.slice(7);
  if (isIP(rest) === 4) return rest;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
  if (!hex) return undefined;
  const high = Number.parseInt(hex[1] ?? "0", 16);
  const low = Number.parseInt(hex[2] ?? "0", 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

/** Whether an address is one no download may reach: loopback, unspecified, link-local, or a cloud metadata service. */
export function forbiddenAddress(address: string): boolean {
  const v4 = mappedV4(address) ?? address;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split(".").map(Number);
    return a === 127 || a === 0 || (a === 169 && b === 254) || v4 === "100.100.100.200";
  }
  const lower = address.toLowerCase();
  return lower === "::1" || lower === "::" || /^fe[89ab][0-9a-f]:/.test(lower) || lower.startsWith("fd00:ec2:");
}

/** Whether a URL's host is written as an address no download may reach, or as `localhost`. */
export function forbiddenHost(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host.endsWith(".localhost") || (isIP(host) !== 0 && forbiddenAddress(host));
}

/** A DNS lookup that refuses an answer the rules above forbid. */
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 4);
    const list = (Array.isArray(addresses) ? addresses : []) as LookupAddress[];
    const allowed = list.filter((entry) => !forbiddenAddress(entry.address));
    if (allowed.length === 0) {
      const refused = Object.assign(new Error(`${hostname} resolves to a loopback, link-local or metadata address`), { code: "EFORBIDDEN" });
      return callback(refused, "", 4);
    }
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, allowed);
    const first = allowed[0]!;
    callback(null, first.address, first.family);
  });
};

function checkTarget(url: URL, options: DownloadOptions): void {
  const local = options.allowLocal === true && url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (local) return;
  if (url.protocol !== "https:") throw new DownloadError(`${url.origin} is not HTTPS`);
  if (forbiddenHost(url)) throw new DownloadError(`${url.hostname} is a loopback, link-local or metadata address`);
}

function once(url: URL, headers: Record<string, string>, options: DownloadOptions): Promise<{ response: IncomingMessage; body?: Buffer; location?: string }> {
  return new Promise((resolvePromise, reject) => {
    const local = options.allowLocal === true && url.protocol === "http:";
    const send = local ? httpRequest : httpsRequest;
    const request = send(
      url,
      { method: "GET", headers: { "user-agent": USER_AGENT, ...headers }, ...(local ? {} : { lookup: guardedLookup }), timeout: options.timeoutMs },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          resolvePromise({ response, location: response.headers.location });
          return;
        }
        if (status < 200 || status >= 300) {
          response.resume();
          reject(new DownloadError(`${url.origin}${url.pathname} answered ${status}`));
          return;
        }
        const declared = Number(response.headers["content-length"]);
        if (Number.isFinite(declared) && declared > options.maxBytes) {
          response.destroy();
          reject(new DownloadError(`${url.origin}${url.pathname} is larger than ${Math.round(options.maxBytes / (1024 * 1024))} MB`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > options.maxBytes) {
            response.destroy();
            reject(new DownloadError(`${url.origin}${url.pathname} is larger than ${Math.round(options.maxBytes / (1024 * 1024))} MB`));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => resolvePromise({ response, body: Buffer.concat(chunks, total) }));
        response.on("error", (error) => reject(new DownloadError(error.message)));
      },
    );
    request.on("timeout", () => request.destroy(new DownloadError(`${url.origin} did not answer within ${Math.round(options.timeoutMs / 1000)}s`)));
    request.on("error", (error) => reject(error instanceof DownloadError ? error : new DownloadError(`${url.origin}: ${error.message}`)));
    request.end();
  });
}

/** The body at `address`, following redirects under the rules above. */
export async function download(address: string, options: DownloadOptions): Promise<Buffer> {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new DownloadError(`${JSON.stringify(address)} is not a URL`);
  }
  const origin = url.origin;
  const deadline = Date.now() + options.timeoutMs;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    checkTarget(url, options);
    // The configured headers go to the origin they were written for, and to no other.
    const headers = url.origin === origin ? (options.headers ?? {}) : {};
    const remaining = Math.max(1, deadline - Date.now());
    const { body, location } = await once(url, headers, { ...options, timeoutMs: remaining });
    if (body !== undefined) return body;
    try {
      url = new URL(location ?? "", url);
    } catch {
      throw new DownloadError(`${url.origin} redirected to something that is not a URL`);
    }
  }
  throw new DownloadError(`${origin} redirected more than ${MAX_REDIRECTS} times`);
}
