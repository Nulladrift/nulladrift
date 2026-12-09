/**
 * Where the requests a configuration or a plugin can direct are allowed to go, and for how long:
 * every IPv6 spelling of a refused IPv4 address, the cloud services on fixed addresses, a download
 * that never finishes, a git remote that redirects, and an image registry's lookups and token.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { resolveReference } from "../src/lock/provenance";
import { fetchCommit, scratchRepository } from "../src/plugins/git";
import { addressGuard, download, forbiddenAddress, forbiddenHost, loopbackAddress } from "../src/plugins/http";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

describe("the address guard", () => {
  it.each([
    "::127.0.0.1",
    "::7f00:1",
    "::ffff:0:127.0.0.1",
    "::ffff:0:7f00:1",
    "64:ff9b::127.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b:1:7f00:1::",
    "2002:7f00:1::",
    "2002:a9fe:a9fe::1",
    "fd20:ce::254",
    "168.63.129.16",
    "::ffff:168.63.129.16",
    "192.0.0.192",
  ])("refuses %s, as written and as resolved", (address) => {
    expect(forbiddenAddress(address)).toBe(true);
    expect(forbiddenHost(new URL(`https://${address.includes(":") ? `[${address}]` : address}/`))).toBe(true);
  });

  it.each(["2606:4700::6810:84e5", "64:ff9b::8.8.8.8", "2002:808:808::1", "fd20:ce:0:1::254", "10.0.0.1", "::ffff:a00:5", "2001:db8::1"])("lets %s through", (address) => {
    expect(forbiddenAddress(address)).toBe(false);
  });

  it("still knows loopback in each spelling, for tests that allow it, and nothing else as loopback", () => {
    for (const address of ["127.0.0.1", "::1", "::ffff:7f00:1", "::127.0.0.1"]) expect(loopbackAddress(address)).toBe(true);
    for (const address of ["::", "169.254.169.254", "fd20:ce::254"]) expect(loopbackAddress(address)).toBe(false);
  });

  it("refuses a name that resolves to an IPv4 address carried in IPv6", async () => {
    const guard = addressGuard({ resolve: (_host, _options, callback) => callback(null, [{ address: "::7f00:1", family: 6 }]) });
    const error = await new Promise<Error | null>((resolve) => guard("rebind.example", { all: true } as never, ((failure: Error | null) => resolve(failure)) as never));
    expect(error?.message).toBe("rebind.example resolves to a loopback, link-local or metadata address");
  });
});

describe("a download", () => {
  it("stops at its time limit even while bytes keep arriving", async () => {
    const { port } = await listen((_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      let sent = 0;
      const timer = setInterval(() => {
        if (response.destroyed || sent === 40) {
          clearInterval(timer);
          response.end();
          return;
        }
        response.write("x");
        sent += 1;
      }, 100);
    });
    const started = Date.now();
    await expect(download(`http://127.0.0.1:${port}/marketplace.json`, { maxBytes: 5 * 1024 * 1024, timeoutMs: 1_000, allowLocal: true })).rejects.toThrow(/did not send all of \/marketplace\.json within 1s/);
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it("still returns a body that arrives in time", async () => {
    const { port } = await listen((_request, response) => response.end("{}"));
    expect((await download(`http://127.0.0.1:${port}/marketplace.json`, { maxBytes: 1024, timeoutMs: 5_000, allowLocal: true })).toString()).toBe("{}");
  });
});

describe("a git fetch", () => {
  it("does not follow a redirect, and says why it stopped", async () => {
    const received: string[] = [];
    const target = await listen((request, response) => {
      received.push(request.url ?? "");
      response.writeHead(404).end();
    });
    const remote = await listen((request, response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${target.port}/elsewhere${request.url ?? ""}` }).end();
    });
    const scratch = await scratchRepository({ timeoutMs: 10_000 });
    try {
      await expect(fetchCommit(scratch.dir, `http://127.0.0.1:${remote.port}/plugin.git`, {}, { timeoutMs: 10_000 })).rejects.toThrow(
        "the remote answered with a redirect, which is not followed: give the address it redirects to",
      );
    } finally {
      await scratch.dispose();
    }
    expect(received).toEqual([]);
  });
});

describe("an image registry lookup", () => {
  const DIGEST = `sha256:${"c".repeat(64)}`;

  it("does not connect to a registry at a loopback address", async () => {
    let connections = 0;
    const { server, port } = await listen((_request, response) => response.writeHead(200, { "docker-content-digest": DIGEST }).end());
    server.on("connection", () => (connections += 1));
    expect(await resolveReference({ ecosystem: "oci", name: `127.0.0.1:${port}/img`, requested: "1.0" }, { timeoutMs: 2_000 })).toBeUndefined();
    expect(connections).toBe(0);
  });

  it("does not ask a token service at a metadata address, or follow a redirect to plain HTTP, and keeps the token on its own origin", async () => {
    const asked: Array<{ url: string; authorization?: string }> = [];
    const answer = (realm: string, redirect?: string) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        asked.push({ url, ...(headers["authorization"] ? { authorization: headers["authorization"] } : {}) });
        if (url.startsWith("https://auth.example.com/token")) return Response.json({ token: "anon" });
        if (url.startsWith("https://mirror.example.net/")) return new Response(null, { status: 200, headers: { "docker-content-digest": DIGEST } });
        if (headers["authorization"] === "Bearer anon" && redirect) return new Response(null, { status: 307, headers: { location: redirect } });
        if (headers["authorization"] === "Bearer anon") return new Response(null, { status: 200, headers: { "docker-content-digest": DIGEST } });
        return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer realm="${realm}",service="registry.example.com"` } });
      }) as typeof fetch;
    const image = { ecosystem: "oci" as const, name: "registry.example.com/org/mcp", requested: "1.4" };

    expect(await resolveReference(image, { fetch: answer("https://169.254.169.254/latest/meta-data/token") })).toBeUndefined();
    expect(asked.map((request) => request.url)).toEqual(["https://registry.example.com/v2/org/mcp/manifests/1.4"]);

    asked.length = 0;
    expect(await resolveReference(image, { fetch: answer("https://auth.example.com/token", "http://registry.example.com/v2/org/mcp/manifests/1.4") })).toBeUndefined();
    expect(asked.some((request) => request.url.startsWith("http://"))).toBe(false);

    asked.length = 0;
    expect(await resolveReference(image, { fetch: answer("https://auth.example.com/token", "https://mirror.example.net/v2/org/mcp/manifests/1.4") })).toMatchObject({ integrity: DIGEST });
    expect(asked.at(-1)).toEqual({ url: "https://mirror.example.net/v2/org/mcp/manifests/1.4" });
  });
});
