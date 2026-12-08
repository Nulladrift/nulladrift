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
import { lookup as dnsLookup, type LookupAddress, type LookupAllOptions } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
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

/** What every refusal of an address says it is, here and wherever these rules are applied. */
export const FORBIDDEN_ADDRESS = "a loopback, link-local or metadata address";

/**
 * Cloud metadata services' own names, refused by name so that no lookup is needed to refuse them:
 * Google Cloud's (`metadata.google.internal`, and `metadata` through its search domain) and EC2's
 * (`instance-data`). Each resolves to an address refused below anyway, where it resolves at all.
 */
const METADATA_NAMES = new Set(["metadata.google.internal", "metadata", "instance-data", "instance-data.ec2.internal"]);

/** A URL's host as these rules read it: no brackets, lower case, no trailing dot (`localhost.` is `localhost`). */
function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "");
}

/** Whether a URL's host is written as an address no download may reach, as `localhost`, or as a metadata service's name. */
export function forbiddenHost(url: URL): boolean {
  const host = hostOf(url);
  return host === "localhost" || host.endsWith(".localhost") || METADATA_NAMES.has(host) || (isIP(host) !== 0 && forbiddenAddress(host));
}

/** Whether an address is loopback, in any spelling: what a test's own server listens on. */
export function loopbackAddress(address: string): boolean {
  const v4 = mappedV4(address) ?? address;
  if (isIP(v4) === 4) return v4.startsWith("127.");
  return address.toLowerCase() === "::1";
}

/** Whether a URL's host is loopback as written: `localhost`, or a loopback address. */
export function loopbackHost(url: URL): boolean {
  const host = hostOf(url);
  return host === "localhost" || host.endsWith(".localhost") || (isIP(host) !== 0 && loopbackAddress(host));
}

/** `dns.lookup` asked for every address, as the guard below asks it. Tests give their own. */
export type Resolver = (hostname: string, options: LookupAllOptions, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

const systemResolver: Resolver = (hostname, options, callback) => dnsLookup(hostname, options, callback);

/**
 * A DNS lookup for a connection, which refuses an answer the rules above forbid. It is the lookup
 * the connection itself makes, and only the addresses it lets through are connected to, so a name
 * cannot resolve one way for a check and another for the connection. `allowLoopback` lets a
 * loopback answer through, for tests (see `localSourcesAllowed`); never a link-local or metadata one.
 */
export function addressGuard(options: { allowLoopback?: boolean; resolve?: Resolver } = {}): LookupFunction {
  const resolve = options.resolve ?? systemResolver;
  return (hostname, lookupOptions, callback) => {
    resolve(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error) return callback(error, "", 4);
      const list = Array.isArray(addresses) ? addresses : [];
      const allowed = list.filter((entry) => !forbiddenAddress(entry.address) || (options.allowLoopback === true && loopbackAddress(entry.address)));
      if (allowed.length === 0) {
        const refused = Object.assign(new Error(`${hostname} resolves to ${FORBIDDEN_ADDRESS}`), { code: "EFORBIDDEN" });
        return callback(refused, "", 4);
      }
      if ((lookupOptions as { all?: boolean }).all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, allowed);
      const first = allowed[0]!;
      callback(null, first.address, first.family);
    });
  };
}

const guardedLookup: LookupFunction = addressGuard();

/** A request refused because of where it would go: before any connection, with nothing sent. */
export class ForbiddenAddressError extends Error {
  readonly code = "EFORBIDDEN";
}

/**
 * `fetch` for an address somebody else chose, such as a plugin's MCP server: the rules above, on
 * the host as written and on every address the connection's own lookup returns (`addressGuard`).
 *
 * Over `node:http` rather than the global `fetch`, whose lookup cannot be replaced without a
 * dependency, so that the address checked is the address connected to. Redirects are not followed
 * here: a 3xx is answered as it is, and the MCP client follows a redirect only within an origin, by
 * calling this again for the new URL, which is held to the same rules.
 */
export function addressGuardedFetch(options: { allowLoopback?: boolean; resolve?: Resolver } = {}): typeof fetch {
  const lookup = addressGuard(options);
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new TypeError(`${url.protocol} URLs are not fetched`);
    if (forbiddenHost(url) && !(options.allowLoopback === true && loopbackHost(url))) {
      throw new ForbiddenAddressError(`${url.hostname} is ${FORBIDDEN_ADDRESS}, which is not connected to`);
    }
    const body = request.body === null ? undefined : Buffer.from(await request.arrayBuffer());
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name] = value;
    });
    return new Promise<Response>((resolvePromise, reject) => {
      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      // A new connection each time (`agent: false`), so none is reused that another lookup made.
      const outgoing = send(url, { method: request.method, headers, lookup, agent: false, signal: request.signal }, (incoming) => {
        const status = incoming.statusCode ?? 0;
        if (status < 200 || status > 599) {
          incoming.destroy();
          reject(new TypeError(`${url.origin} answered with status ${status}`));
          return;
        }
        const responseHeaders = new Headers();
        for (let index = 0; index + 1 < incoming.rawHeaders.length; index += 2) responseHeaders.append(incoming.rawHeaders[index]!, incoming.rawHeaders[index + 1]!);
        const empty = request.method === "HEAD" || status === 204 || status === 205 || status === 304;
        if (empty) incoming.resume();
        resolvePromise(new Response(empty ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>), { status, statusText: incoming.statusMessage ?? "", headers: responseHeaders }));
      });
      outgoing.on("error", (error: NodeJS.ErrnoException) => reject(error.code === "EFORBIDDEN" ? new ForbiddenAddressError(`${error.message}, which is not connected to`) : error));
      outgoing.end(body);
    });
  }) as typeof fetch;
}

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
