/**
 * Asking OSV.dev which advisories name each pinned release.
 *
 * Two steps, as the API is built: `POST /v1/querybatch` with each release's exact name and version
 * answers the ids that affect it, matched by the ecosystem's own version rules on OSV's side; then
 * `GET /v1/vulns/{id}` for each id, for the rating, the summary, the aliases and the fixed release.
 *
 * Never throws, and never decides anything: a lookup that did not finish is an answer of its own,
 * with the reason, so the caller can say "advisories not checked" rather than "none known". Nothing
 * partial is passed on, since a list missing the one critical record reads as a list without it.
 */
import { isAdvisoryId, mergeAdvisories, OSV_API, osvQuery, readOsvRecord, type Advisory, type PinnedRelease } from "@nulladrift/core";
import { USER_AGENT } from "../lib/version";

export interface LookupOptions {
  /** For tests, which must never reach osv.dev. */
  fetch?: typeof fetch;
  /** For the whole lookup, every request included. */
  timeoutMs?: number;
}

export type LookupResult = { ok: true; advisories: Map<string, Advisory[]> } | { ok: false; reason: string };

/** The key a release is looked up and answered under. */
export function releaseKey(release: PinnedRelease): string {
  return JSON.stringify([release.ecosystem, release.name, release.version]);
}

const DEFAULT_TIMEOUT_MS = 30_000;
/** Queries per batch request, as OSV's own scanner sends them. */
const BATCH_SIZE = 1_000;
/** Pages read for one query. OSV pages past 1,000 ids for one query, which no single release has. */
const MAX_PAGES = 5;
/** Records fetched in one run. More than any set of pinned releases has; past it, the lookup says so rather than guess. */
const MAX_RECORDS = 1_000;
const CONCURRENCY = 8;
/** OSV caps a response at 32 MiB over HTTP/1.1. A batch of ids is far smaller, and one record smaller still. */
const MAX_BATCH_BYTES = 32 * 1024 * 1024;
const MAX_RECORD_BYTES = 4 * 1024 * 1024;

class LookupFailed extends Error {}

/** A JSON body, read up to `limit` bytes. */
async function boundedJson(response: Response, limit: number): Promise<unknown> {
  if (response.body === null) throw new LookupFailed("api.osv.dev sent an empty answer");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new LookupFailed(`api.osv.dev sent more than ${Math.round(limit / 1024 / 1024)} MB`);
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new LookupFailed("api.osv.dev's answer was not JSON");
  }
}

/**
 * Why a request did not finish, in words for a log line. The message is this tool's own, never a
 * body or a header the other side wrote.
 */
function failureReason(error: unknown, timeoutMs: number): string {
  if (error instanceof LookupFailed) return error.message;
  const name = (error as { name?: unknown })?.name;
  if (name === "TimeoutError" || name === "AbortError") return `api.osv.dev did not answer within ${Math.round(timeoutMs / 1000)}s`;
  const code = (error as { cause?: { code?: unknown } })?.cause?.code;
  return typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? `could not reach api.osv.dev (${code})` : "could not reach api.osv.dev";
}

async function request(path: string, init: { method: "GET" | "POST"; body?: string }, limit: number, options: LookupOptions, signal: AbortSignal): Promise<unknown> {
  const response = await (options.fetch ?? fetch)(`${OSV_API}${path}`, {
    method: init.method,
    headers: { accept: "application/json", "user-agent": USER_AGENT, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
    ...(init.body === undefined ? {} : { body: init.body }),
    // The address is fixed; an answer that points somewhere else is not followed.
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new LookupFailed(`api.osv.dev answered ${response.status}`);
  }
  return boundedJson(response, limit);
}

/** The ids each query's answer names, and the page token where there are more. */
function readBatch(body: unknown, expected: number): Array<{ ids: string[]; next?: string }> {
  const results = (body as { results?: unknown } | null)?.results;
  if (!Array.isArray(results) || results.length !== expected) throw new LookupFailed("api.osv.dev's answer did not match the question");
  return results.map((result) => {
    const entry = (result ?? {}) as { vulns?: unknown; next_page_token?: unknown };
    const vulns = Array.isArray(entry.vulns) ? entry.vulns : [];
    const ids = vulns.map((vuln) => (vuln as { id?: unknown } | null)?.id).filter(isAdvisoryId);
    const next = typeof entry.next_page_token === "string" && entry.next_page_token.length > 0 ? entry.next_page_token : undefined;
    return next === undefined ? { ids } : { ids, next };
  });
}

/** Runs `work` over `items`, a few at a time. */
async function pooled<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      for (let index = next++; index < items.length; index = next++) results[index] = await work(items[index]!);
    }),
  );
  return results;
}

/**
 * The advisories OSV.dev holds for each release, by `releaseKey`, merged where two databases
 * recorded the same flaw. Every release asked about has an entry, empty when nothing names it.
 */
export async function lookUpAdvisories(releases: readonly PinnedRelease[], options: LookupOptions = {}): Promise<LookupResult> {
  const unique = [...new Map(releases.map((release) => [releaseKey(release), release])).values()];
  const advisories = new Map<string, Advisory[]>(unique.map((release) => [releaseKey(release), []]));
  if (unique.length === 0) return { ok: true, advisories };

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    // The ids for each release, page by page.
    const idsOf = new Map<string, Set<string>>(unique.map((release) => [releaseKey(release), new Set<string>()]));
    for (let start = 0; start < unique.length; start += BATCH_SIZE) {
      let pending = unique.slice(start, start + BATCH_SIZE).map((release) => ({ release, page: undefined as string | undefined }));
      for (let page = 0; pending.length > 0; page += 1) {
        if (page === MAX_PAGES) throw new LookupFailed(`api.osv.dev had more than ${MAX_PAGES} pages of advisories for one release`);
        const queries = pending.map(({ release, page: token }) => ({ ...osvQuery(release), ...(token === undefined ? {} : { page_token: token }) }));
        const answers = readBatch(await request("/v1/querybatch", { method: "POST", body: JSON.stringify({ queries }) }, MAX_BATCH_BYTES, options, signal), queries.length);
        const following: typeof pending = [];
        answers.forEach((answer, index) => {
          const release = pending[index]!.release;
          for (const id of answer.ids) idsOf.get(releaseKey(release))!.add(id);
          if (answer.next !== undefined) following.push({ release, page: answer.next });
        });
        pending = following;
      }
    }

    const ids = [...new Set([...idsOf.values()].flatMap((set) => [...set]))].sort();
    if (ids.length > MAX_RECORDS) throw new LookupFailed(`api.osv.dev named ${ids.length} advisories, more than the ${MAX_RECORDS} this reads in one run`);
    const records = new Map<string, unknown>();
    await pooled(ids, async (id) => {
      const record = await request(`/v1/vulns/${encodeURIComponent(id)}`, { method: "GET" }, MAX_RECORD_BYTES, options, signal);
      // The record asked for, and no other: an answer under another id is not this advisory.
      if ((record as { id?: unknown } | null)?.id !== id) throw new LookupFailed(`api.osv.dev answered for ${id} with another record`);
      records.set(id, record);
    });

    for (const release of unique) {
      const read = [...idsOf.get(releaseKey(release))!].map((id) => readOsvRecord(records.get(id), release)).filter((advisory): advisory is Advisory => advisory !== undefined);
      advisories.set(releaseKey(release), mergeAdvisories(read));
    }
    return { ok: true, advisories };
  } catch (error) {
    return { ok: false, reason: failureReason(error, timeoutMs) };
  }
}
