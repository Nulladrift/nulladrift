/**
 * A stand-in for osv.dev and for the two public registries, for the tests of known advisories.
 *
 * No test reaches osv.dev (see no-osv.setup.ts). The fake answers as the API does, matching each
 * query's exact version against the records' ranges, and keeps every query it was sent. The npm
 * records are OSV's own (core's test fixtures); the PyPI ones are built to the same schema for a
 * package that does not exist.
 */
import { readFile } from "node:fs/promises";
import { vi } from "vitest";
import { compareVersions, type PinnedRelease } from "@nulladrift/core";

export const osvRecord = async (id: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(new URL(`../../core/test/fixtures/osv/${id}.json`, import.meta.url), "utf8")) as Record<string, unknown>;

export const FILESYSTEM = "@modelcontextprotocol/server-filesystem";
export const FILESYSTEM_RECORDS = [await osvRecord("GHSA-hc55-p739-j48w"), await osvRecord("GHSA-q66q-fx2p-7w4m")];

/** Two records of one flaw in a PyPI package, from GitHub's database and the Python one, each naming the other. */
export const PYPI_RECORDS = [
  {
    id: "GHSA-0000-1111-2222",
    summary: "example-mcp-server reads files outside its root",
    aliases: ["CVE-2099-0001", "PYSEC-2099-1"],
    modified: "2026-12-01T00:00:00Z",
    database_specific: { severity: "CRITICAL" },
    affected: [{ package: { ecosystem: "PyPI", name: "example-mcp-server" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "1.4.2" }] }] }],
  },
  {
    id: "PYSEC-2099-1",
    details: "example-mcp-server before 1.4.2 reads files outside its root.\nMore detail.",
    aliases: ["CVE-2099-0001", "GHSA-0000-1111-2222"],
    modified: "2026-12-01T00:00:00Z",
    affected: [{ package: { ecosystem: "PyPI", name: "example-mcp-server" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "1.4.2" }] }] }],
  },
];

export interface FakeOsv {
  fetch: typeof fetch;
  /** Every query sent to `/v1/querybatch`, in order. */
  queries: Array<{ package: { ecosystem: string; name: string }; version: string }>;
  /** Every record fetched by id. */
  fetched: string[];
}

/** Whether a record's ranges for the queried package hold its version: OSV's matching, for the events these records use. */
function affects(record: Record<string, unknown>, query: FakeOsv["queries"][number]): boolean {
  const ecosystem: PinnedRelease["ecosystem"] = query.package.ecosystem === "npm" ? "npm" : "pypi";
  const affected = (record["affected"] as Array<{ package: { ecosystem: string; name: string }; ranges: Array<{ events: Array<Record<string, string>> }> }>) ?? [];
  return affected.some(
    (entry) =>
      entry.package.ecosystem === query.package.ecosystem &&
      entry.package.name === query.package.name &&
      entry.ranges.some((range) => {
        let inside = false;
        for (const event of range.events) {
          if (event["introduced"] !== undefined && (event["introduced"] === "0" || compareVersions(ecosystem, query.version, event["introduced"])! >= 0)) inside = true;
          if (event["fixed"] !== undefined && compareVersions(ecosystem, query.version, event["fixed"])! >= 0) inside = false;
          if (event["last_affected"] !== undefined && compareVersions(ecosystem, query.version, event["last_affected"])! > 0) inside = false;
        }
        return inside;
      }),
  );
}

export function fakeOsv(records: Array<Record<string, unknown>>, fail?: "unreachable" | 503 | "hang"): FakeOsv {
  const queries: FakeOsv["queries"] = [];
  const fetched: string[] = [];
  const fake = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input);
    if (fail === "unreachable") throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    if (fail === 503) return new Response("unavailable", { status: 503 });
    if (fail === "hang") {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error)));
    }
    if (url === "https://api.osv.dev/v1/querybatch" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { queries: FakeOsv["queries"] };
      queries.push(...body.queries);
      return Response.json({
        results: body.queries.map((query) => {
          const vulns = records.filter((record) => affects(record, query)).map((record) => ({ id: record["id"], modified: record["modified"] }));
          return vulns.length > 0 ? { vulns } : {};
        }),
      });
    }
    const id = /^https:\/\/api\.osv\.dev\/v1\/vulns\/(.+)$/.exec(url)?.[1];
    if (id !== undefined) {
      fetched.push(decodeURIComponent(id));
      const record = records.find((entry) => entry["id"] === decodeURIComponent(id));
      return record ? Response.json(record) : new Response("not found", { status: 404 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return { fetch: fake, queries, fetched };
}

/** The public registries, answering for the releases these tests pin. Undo with `vi.unstubAllGlobals()`. */
export function registries(): void {
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `https://registry.npmjs.org/@modelcontextprotocol%2Fserver-filesystem/0.6.2`) return Response.json({ version: "0.6.2", dist: { integrity: "sha512-filesystem-0.6.2" } });
    if (url === "https://pypi.org/pypi/example-mcp-server/1.4.1/json") return Response.json({ info: { version: "1.4.1" }, urls: [] });
    // Anything else at the two registries is not found; by host, so no other address is taken for one.
    const host = new URL(url).hostname;
    if (host === "registry.npmjs.org" || host === "pypi.org") return new Response(null, { status: 404 });
    return real(input, init);
  }) as typeof fetch);
}
