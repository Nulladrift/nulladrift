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

/** An IPv6 address as its sixteen bytes, or nothing when it is not one. A zone (`%en0`) is left off. */
function ipv6Bytes(text: string): number[] | undefined {
  let address = text.replace(/^\[|\]$/g, "");
  const zone = address.indexOf("%");
  if (zone >= 0) address = address.slice(0, zone);
  if (isIP(address) !== 6) return undefined;
  // A dotted IPv4 tail (`::ffff:127.0.0.1`) is two groups.
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    address = `${address.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = address.split("::");
  const groups = (part: string | undefined) => (part === undefined || part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16)));
  const head = groups(halves[0]);
  const tail = groups(halves[1]);
  const all = halves.length === 2 ? [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail] : head;
  if (all.length !== 8 || all.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) return undefined;
  return all.flatMap((group) => [group >> 8, group & 0xff]);
}

/**
 * The IPv4 address an IPv6 address carries and reaches, where it carries one: IPv4-mapped
 * (`::ffff:0:0/96`), IPv4-compatible (`::/96`), SIIT (`::ffff:0:0:0/96`), NAT64 (`64:ff9b::/96`, and
 * `64:ff9b:1::/48` laid out as RFC 6052 lays out a /48) and 6to4 (`2002::/16`). Each is checked by
 * the IPv4 rules, so no spelling of a refused IPv4 address gets through as IPv6. `new URL` writes a
 * dotted tail in hex (`[::ffff:7f00:1]`), and Node connects to an address literal without the
 * guarded lookup, so both spellings are read.
 */
function embeddedV4(address: string): string | undefined {
  const bytes = ipv6Bytes(address);
  if (bytes === undefined) return undefined;
  const zero = (from: number, to: number) => bytes.slice(from, to).every((byte) => byte === 0);
  const at = (...indexes: number[]) => indexes.map((index) => bytes[index]).join(".");
  if (zero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return at(12, 13, 14, 15);
  if (zero(0, 8) && bytes[8] === 0xff && bytes[9] === 0xff && zero(10, 12)) return at(12, 13, 14, 15);
  if (zero(0, 12)) return at(12, 13, 14, 15);
  const nat64 = bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b;
  if (nat64 && zero(4, 12)) return at(12, 13, 14, 15);
  if (nat64 && bytes[4] === 0x00 && bytes[5] === 0x01) return at(6, 7, 9, 10);
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return at(2, 3, 4, 5);
  return undefined;
}

/** The IPv4 address that `address` reaches: itself, or the one an IPv6 form carries. */
function asV4(address: string): string | undefined {
  return isIP(address) === 4 ? address : embeddedV4(address);
}

/** Cloud services on a fixed IPv4 address: Alibaba Cloud's metadata, Azure's WireServer, and the address some clouds give theirs in 192.0.0.0/24. */
const METADATA_V4 = new Set(["100.100.100.200", "168.63.129.16", "192.0.0.192"]);

/** Whether an address is one no download may reach: loopback, unspecified, link-local, or a cloud metadata service, in any spelling. */
export function forbiddenAddress(address: string): boolean {
  const v4 = asV4(address);
  if (v4 !== undefined) {
    const [a, b] = v4.split(".").map(Number);
    return a === 127 || a === 0 || (a === 169 && b === 254) || METADATA_V4.has(v4);
  }
  const bytes = ipv6Bytes(address);
  if (bytes === undefined) return false;
  // Link-local (fe80::/10), EC2's metadata (fd00:ec2::/32) and Google Cloud's (fd20:ce::/64).
  if (bytes[0] === 0xfe && ((bytes[1] ?? 0) & 0xc0) === 0x80) return true;
  if (bytes[0] === 0xfd && bytes[1] === 0x00 && bytes[2] === 0x0e && bytes[3] === 0xc2) return true;
  return bytes[0] === 0xfd && bytes[1] === 0x20 && bytes[2] === 0x00 && bytes[3] === 0xce && bytes.slice(4, 8).every((byte) => byte === 0);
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
  const bytes = ipv6Bytes(address);
  if (bytes !== undefined && bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return true;
  return asV4(address)?.startsWith("127.") ?? false;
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

/**
 * One request, answered in full by `deadline` or not at all. The socket's own timeout notices only a
 * connection that goes quiet; the deadline is a timer of its own that ends the request wherever it
 * has got to.
 */
function once(url: URL, headers: Record<string, string>, options: DownloadOptions, deadline: number): Promise<{ response: IncomingMessage; body?: Buffer; location?: string }> {
  return new Promise((resolvePromise, reject) => {
    const local = options.allowLocal === true && url.protocol === "http:";
    const send = local ? httpRequest : httpsRequest;
    const remaining = Math.max(1, deadline - Date.now());
    const settle = <T>(finish: (value: T) => void) => (value: T) => {
      clearTimeout(timer);
      finish(value);
    };
    const done = settle(resolvePromise);
    const fail = settle(reject);
    const request = send(
      url,
      { method: "GET", headers: { "user-agent": USER_AGENT, ...headers }, ...(local ? {} : { lookup: guardedLookup }), timeout: remaining },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          done({ response, location: response.headers.location });
          return;
        }
        if (status < 200 || status >= 300) {
          response.resume();
          fail(new DownloadError(`${url.origin}${url.pathname} answered ${status}`));
          return;
        }
        const declared = Number(response.headers["content-length"]);
        if (Number.isFinite(declared) && declared > options.maxBytes) {
          response.destroy();
          fail(new DownloadError(`${url.origin}${url.pathname} is larger than ${Math.round(options.maxBytes / (1024 * 1024))} MB`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > options.maxBytes) {
            response.destroy();
            fail(new DownloadError(`${url.origin}${url.pathname} is larger than ${Math.round(options.maxBytes / (1024 * 1024))} MB`));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => done({ response, body: Buffer.concat(chunks, total) }));
        response.on("error", (error) => fail(error instanceof DownloadError ? error : new DownloadError(error.message)));
      },
    );
    // Settled before the request is ended, so that the end of a body cut short is never taken for the whole of it.
    const stop = (error: DownloadError) => {
      fail(error);
      request.destroy();
    };
    // Read by `settle` only once the request has begun, after this line.
    const timer = setTimeout(() => stop(new DownloadError(`${url.origin} did not send all of ${url.pathname} within ${Math.round(options.timeoutMs / 1000)}s`)), remaining);
    request.on("timeout", () => stop(new DownloadError(`${url.origin} did not answer within ${Math.round(options.timeoutMs / 1000)}s`)));
    request.on("error", (error) => fail(error instanceof DownloadError ? error : new DownloadError(`${url.origin}: ${error.message}`)));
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
    const { body, location } = await once(url, headers, options, deadline);
    if (body !== undefined) return body;
    try {
      url = new URL(location ?? "", url);
    } catch {
      throw new DownloadError(`${url.origin} redirected to something that is not a URL`);
    }
  }
  throw new DownloadError(`${origin} redirected more than ${MAX_REDIRECTS} times`);
}
