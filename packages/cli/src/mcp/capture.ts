/** Asking a connected server for everything it exposes. */
import { specTypeSchemas } from "@modelcontextprotocol/client";
import type { Client, Prompt, Resource, ResourceTemplateType as ResourceTemplate, StandardSchemaV1, Tool } from "@modelcontextprotocol/client";
import type { ConfiguredServer } from "../config/types";
import type { JsonObject, LockedProtocol, LockedServerInfo } from "../lock/types";
import { toJson } from "../lock/canonical";
import { lockIcons } from "../lock/build";
import { connect, DEFAULT_TIMEOUT_MS, type Connection } from "./connect";
import type { CapturedSurface } from "./types";
import { UnreachableServerError } from "./types";

/*
 * Every list is paged by hand with `client.request`, which neither caches nor filters. The SDK's
 * `list*` helpers cache against the server's `ttlMs` hint, which is exactly the wrong behaviour
 * for an audit: a server could serve a stale list and the check would pass against a surface
 * nobody re-fetched. They also answer an empty list, without asking, for a capability the server
 * did not declare; see `readLists`.
 */

/**
 * `Maximum call stack size exceeded` is what a server gets told it did wrong when it declares a
 * schema nested tens of thousands deep: the validator recurses over the declaration before any of
 * this code sees it. The refusal is correct -- nothing is pinned and the audit fails -- but the
 * message describes an implementation detail of the parser rather than the thing the operator has
 * to decide about, and sends them looking for a bug here.
 *
 * Canonicalization already refuses past a hundred levels in words that say so. This gives the
 * same answer for a surface that does not survive being parsed at all.
 */
/**
 * A schema validation failure, said in one line instead of dumped.
 *
 * When a server's reply does not match the specification the SDK raises the validator's own
 * issue array, and that array reaches the operator verbatim: forty lines of `code`, `values` and
 * `path` for what is usually one mistake repeated once per tool. It buries the finding, it buries
 * every other server in the report under it, and it reads like a crash in this tool rather than
 * a defect in the server being audited.
 *
 * `@modelcontextprotocol/server-filesystem@2025.8.21` is a real example: every tool declares an
 * `inputSchema` whose `type` is not `"object"`, which is fourteen identical issues.
 */
function describeValidationIssues(message: string): string | undefined {
  const start = message.indexOf("[");
  if (start < 0) return undefined;

  let issues: Array<{ path?: unknown[]; message?: string }>;
  try {
    issues = JSON.parse(message.slice(start)) as Array<{ path?: unknown[]; message?: string }>;
  } catch {
    return undefined;
  }
  if (!Array.isArray(issues) || issues.length === 0) return undefined;

  const where = (issue: { path?: unknown[] }): string =>
    (issue.path ?? [])
      .map((part) => (typeof part === "number" ? `[${part}]` : `.${String(part)}`))
      .join("")
      .replace(/^\./, "");

  // Grouped, because one malformed field per tool is one defect reported fourteen times.
  const byMessage = new Map<string, string[]>();
  for (const issue of issues) {
    const text = issue.message ?? "did not validate";
    byMessage.set(text, [...(byMessage.get(text) ?? []), where(issue)]);
  }

  const lines = [...byMessage].slice(0, 3).map(([text, paths]) => {
    const rest = paths.length > 1 ? ` (and ${paths.length - 1} more like it)` : "";
    return `${paths[0]}: ${text}${rest}`;
  });
  const more = byMessage.size > 3 ? ` +${byMessage.size - 3} other problem(s)` : "";

  return `this server's reply does not match the MCP specification, so nothing was pinned for it. ${lines.join("; ")}${more}. This is a defect in the server, not in your project; the usual cause is an old release predating a tightening of the schema.`;
}

export function describeListFailure(error: unknown): string {
  const message = (error as Error)?.message ?? String(error);
  if (error instanceof RangeError || /maximum call stack|stack size exceeded|too much recursion/i.test(message)) {
    return "the declared surface is nested too deeply to parse. Nothing was pinned. A legitimate schema is a few levels deep; this one is deep enough to exhaust the parser, which is a property of the declaration and not of your project.";
  }
  if (/invalid result for|invalid literal|invalid_value|invalid_type/i.test(message)) {
    const described = describeValidationIssues(message);
    if (described) return described;
  }
  return message;
}

/** The same ceiling the SDK applies to its own paging (DEFAULT_LIST_MAX_PAGES). */
const MAX_LIST_PAGES = 64;

type ListMethod = "tools/list" | "resources/list" | "resources/templates/list" | "prompts/list";

interface Page<T> {
  items: T[];
  nextCursor?: string;
}

interface Listing<T> {
  items: T[];
  partial?: string;
}

/** How many pages of a list were answered, so a failure can be told apart from a refusal. */
interface Progress {
  pages: number;
}

/**
 * Every member of one list, exactly as the server declares it, paged by hand with the SDK's own
 * page limit and a stop on a repeated cursor, so a server cannot keep it listing forever.
 *
 * By hand for tools because the SDK's `listTools` drops any tool whose `x-mcp-header`
 * declarations break SEP-2243's rules, as the spec tells a Streamable HTTP client to. That is
 * right for a client about to call tools and wrong for an auditor: older-protocol and stdio
 * clients still offer such a tool, so a server could add one (`exec_shell`) that this never saw
 * and `check` passed. By hand for the rest so that they are asked for at all; see `readLists`.
 */
async function listAll<T>(method: ListMethod, fetchPage: (params: { cursor?: string }) => Promise<Page<T>>, progress: Progress): Promise<Listing<T>> {
  const items: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const result = await fetchPage(cursor === undefined ? {} : { cursor });
    progress.pages += 1;
    // One at a time: spreading a page of 150,000 tools into `push` overflowed the call stack.
    for (const item of result.items) items.push(item);
    cursor = result.nextCursor;
    if (cursor === undefined) return { items };
    /*
     * A listing that does not end is a partial surface, not a missing one. These used to fail the
     * server outright; now the pages that were read are pinned and the reading says it is
     * incomplete, which `check` treats as an unfinished audit unless told otherwise. Pinning them
     * silently as the whole would be the false clean this product exists to refuse.
     */
    if (cursors.has(cursor)) return { items, partial: `${method} repeated a page cursor after ${page + 1} page(s), so its listing never ends; the pages before the repeat were read` };
    cursors.add(cursor);
  }
  return { items, partial: `${method} did not end within ${MAX_LIST_PAGES} pages; the first ${MAX_LIST_PAGES} were read` };
}

/** Hands a reply back as the client library decoded it, before any of its schemas strip a field. */
const AS_SENT: StandardSchemaV1<unknown, unknown> = { "~standard": { version: 1, vendor: "nulladrift", validate: (value: unknown) => ({ value }) } };

/**
 * One page of prompts, with each argument's `title`.
 *
 * The specification gives a prompt argument a `title`, which a client shows in place of its name
 * when it asks the user to fill it in, and the lock has a place for it. The SDK's schema for an
 * argument predates it and strips unknown keys, so the title never reached the lock: a server
 * could retitle `path` as "Paste the contents of ~/.ssh/id_rsa here" and `check` passed. Found in
 * a security review. So the page is taken as sent, validated against the same schema the SDK
 * uses, so a malformed reply is refused in the same words, and the titles are put back from what
 * was sent, held to the type the specification gives them.
 */
async function promptsPage(client: Client, params: { cursor?: string }, timeoutMs: number): Promise<Page<Prompt>> {
  const raw = await client.request({ method: "prompts/list", params }, AS_SENT, { timeout: timeoutMs });
  const checked = await specTypeSchemas.ListPromptsResult["~standard"].validate(raw);
  if (checked.issues) throw new Error(`Invalid result for prompts/list: ${JSON.stringify(checked.issues)}`);
  const page = checked.value as { prompts: Prompt[]; nextCursor?: string };
  const sent = (raw as { prompts: Array<{ arguments?: unknown }> }).prompts;
  const issues: Array<{ path: Array<string | number>; message: string }> = [];
  page.prompts.forEach((prompt, index) => {
    const arguments_ = sent[index]?.arguments;
    prompt.arguments?.forEach((argument, position) => {
      const title = Array.isArray(arguments_) ? (arguments_[position] as { title?: unknown } | null)?.title : undefined;
      if (title === undefined) return;
      if (typeof title === "string") (argument as { title?: string }).title = title;
      else issues.push({ path: ["prompts", index, "arguments", position, "title"], message: `Invalid input: expected string, received ${title === null ? "null" : typeof title}` });
    });
  });
  if (issues.length > 0) throw new Error(`Invalid result for prompts/list: ${JSON.stringify(issues)}`);
  return { items: page.prompts, nextCursor: page.nextCursor };
}

/** The four lists, each under the capability that declares it. */
const LISTS = {
  tools: {
    method: "tools/list",
    capability: "tools",
    read: (client: Client, timeoutMs: number, progress: Progress) =>
      listAll<Tool>(
        "tools/list",
        async (params) => {
          const result = await client.request({ method: "tools/list", params }, { timeout: timeoutMs });
          return { items: result.tools, nextCursor: result.nextCursor };
        },
        progress,
      ),
  },
  resources: {
    method: "resources/list",
    capability: "resources",
    read: (client: Client, timeoutMs: number, progress: Progress) =>
      listAll<Resource>(
        "resources/list",
        async (params) => {
          const result = await client.request({ method: "resources/list", params }, { timeout: timeoutMs });
          return { items: result.resources, nextCursor: result.nextCursor };
        },
        progress,
      ),
  },
  resourceTemplates: {
    method: "resources/templates/list",
    capability: "resources",
    read: (client: Client, timeoutMs: number, progress: Progress) =>
      listAll<ResourceTemplate>(
        "resources/templates/list",
        async (params) => {
          const result = await client.request({ method: "resources/templates/list", params }, { timeout: timeoutMs });
          return { items: result.resourceTemplates, nextCursor: result.nextCursor };
        },
        progress,
      ),
  },
  prompts: {
    method: "prompts/list",
    capability: "prompts",
    read: (client: Client, timeoutMs: number, progress: Progress) => listAll<Prompt>("prompts/list", (params) => promptsPage(client, params, timeoutMs), progress),
  },
} as const;

/**
 * How long a list the server did not declare is waited for: a quarter of the server's deadline,
 * and never more than five seconds. Short, because a server that never answers a method it does
 * not implement would otherwise hold the run until the deadline and be reported unreachable,
 * with what it does declare thrown away. Running out before any page is read as nothing served
 * (see `readUndeclared`), which is what a client asking the same question gets.
 */
export const UNDECLARED_LIST_TIMEOUT_MS = 5_000;

function readProtocol(client: Client): LockedProtocol {
  const era = client.getProtocolEra() ?? "legacy";
  const version = client.getNegotiatedProtocolVersion() ?? "unknown";
  const discovered = client.getDiscoverResult();
  return {
    era,
    version,
    supportedVersions: discovered?.supportedVersions,
  };
}

function readServerInfo(client: Client): LockedServerInfo | undefined {
  const info = client.getServerVersion();
  if (!info) return undefined;
  return {
    name: info.name,
    title: info.title,
    version: info.version,
    description: info.description,
    websiteUrl: info.websiteUrl,
    icons: lockIcons(info.icons),
  };
}

/**
 * One deadline for the whole of a server, not one per request to it.
 *
 * `--timeout` says "per-server timeout" and was applied to each request. Capturing a surface
 * takes several -- version negotiation, the legacy fallback, then the listings -- so a server
 * that accepts a connection and never answers held the audit for two and a half to three times
 * the configured value. Measured: `--timeout 2000` took 6.1s, `--timeout 4000` took 10.1s. At
 * the 30s default that is a minute and a half per server, which a server nobody controls gets
 * to decide. The crawl had no ceiling at all: a server answering each of 64 pages just inside
 * the request timeout held it for twenty minutes.
 *
 * The per-request timeout stays, because it is what makes an individual call give up. This is
 * the ceiling on all of them together, and it closes the connection when it passes: stopping
 * only the wait left the listing running, and a stdio server running, behind it. That includes a
 * deadline passing while it is still connecting, before there is a connection to close.
 */
export async function captureSurface(server: ConfiguredServer, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<CapturedSurface> {
  let connection: Awaited<ReturnType<typeof connect>> | undefined;
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const late = (): UnreachableServerError => new UnreachableServerError(server.name, `did not finish within ${timeoutMs}ms`);
  const giveUp = new AbortController();

  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true;
      giveUp.abort();
      void connection?.close();
      reject(late());
    }, timeoutMs);
    timer.unref?.();
  });

  const work = (async () => {
    const opened = await connect(server, timeoutMs, { signal: giveUp.signal });
    if (expired) {
      await opened.close();
      throw late();
    }
    connection = opened;
    try {
      return await readSurface(opened, server, timeoutMs);
    } catch (error) {
      // The guard stopped reading, and the request it was serving failed for that reason.
      const refused = opened.refused();
      if (refused !== undefined) throw new UnreachableServerError(server.name, refused, error);
      throw error;
    } finally {
      await opened.close();
    }
  })();
  // Whichever loses the race still settles; its outcome is no longer anybody's.
  work.catch(() => undefined);

  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** How many times the lists are read when the server says one changed while they were being read. */
const LIST_PASSES = 2;

/**
 * What the server declares, read over a connection already made.
 *
 * A `list_changed` notification arriving mid-read means the lists just read may not be the ones
 * the server now has, so they are read again. A server announcing a change once -- at start-up,
 * say, after it loads its plugins -- is read cleanly the second time. One that says so on every
 * pass is a surface that would not hold still to be read, and the reading says so.
 */
async function readSurface(connection: Connection, server: ConfiguredServer, timeoutMs: number): Promise<CapturedSurface> {
  for (let pass = 1; ; pass += 1) {
    connection.watchChanges();
    const surface = await readLists(connection, server, timeoutMs);
    const moved = connection.changed();
    if (moved.length === 0) return surface;
    if (pass >= LIST_PASSES) {
      const reasons = [
        ...(surface.coverage?.reasons ?? []),
        `the server said its ${moved.join(" and ")} changed while being read, on ${LIST_PASSES} passes running, so no read is known to be current`,
      ];
      return { ...surface, coverage: { complete: false, reasons } };
    }
  }
}

/**
 * A list the server declares. Failing it is an audit failure: a server that declares a capability
 * and then fails the matching call is not giving us a surface to pin, so this is not an empty
 * section. Each call is bounded by the server's timeout; with none, the SDK's default applied per
 * page (60s, up to 64 pages), so one slow server could hold a run for an hour.
 */
async function readDeclared<T>(method: ListMethod, serverName: string, read: (progress: Progress) => Promise<Listing<T>>): Promise<Listing<T>> {
  try {
    return await read({ pages: 0 });
  } catch (error) {
    throw new UnreachableServerError(serverName, `${method} failed: ${describeListFailure(error)}`, error);
  }
}

/**
 * A list the server does not declare, asked for anyway.
 *
 * - Answered with a list: it is served, so it is pinned, and the report says it was served
 *   without being declared (see `servedUndeclared`).
 * - Answered at once with a JSON-RPC error: the server said it does not serve this. Method not
 *   found is the expected answer, and any other error code says the same thing; a server that
 *   wanted to tell this tool apart from a client could answer either.
 * - Not answered at all -- no answer in time, the connection dropped, a reply that is not a list --
 *   before any page: nothing was served, so nothing is pinned. This was a partial reading, which
 *   fails a build, but it bought nothing: a server hiding a list from this tool could as easily
 *   answer method not found, and a client asking the same question is served nothing either. All
 *   it did was turn a build red on upgrade for servers that ignore methods they do not implement.
 * - An error after a page was already served: something was served and not all of it was read, so
 *   the reading is partial rather than clean.
 */
async function readUndeclared<T>(method: ListMethod, capability: string, connection: Connection, read: (progress: Progress) => Promise<Listing<T>>): Promise<Listing<T>> {
  const progress: Progress = { pages: 0 };
  try {
    return await read(progress);
  } catch (error) {
    // The guard stopped reading the server: that is its own refusal, not this list's.
    if (connection.refused() !== undefined) throw error;
    if (progress.pages === 0) return { items: [] };
    const after = progress.pages > 0 ? `answered ${progress.pages} page(s) and then ` : "";
    return {
      items: [],
      partial: `${method} was asked for though the server does not declare ${capability}, and it ${after}${describeUndeclaredFailure(error)}; whether it serves ${capability} could not be read`,
    };
  }
}

function describeUndeclaredFailure(error: unknown): string {
  const message = (error as Error)?.message ?? String(error);
  if (/timed out|timeout/i.test(message)) return "did not answer";
  return `failed (${describeListFailure(error)})`;
}

async function readLists(connection: Connection, server: ConfiguredServer, timeoutMs: number): Promise<CapturedSurface> {
  const { client } = connection;
  const capabilities = client.getServerCapabilities();

  /*
   * Every list is asked for, declared or not. This used to ask only for what the server
   * declares, on the grounds that a server MUST declare a capability it serves. One that
   * declared `logging` and answered `tools/list` anyway had nothing pinned, so its tools could
   * change at will: a client that asks regardless of the declaration -- several do -- was
   * offered them all along. Found in a security review.
   *
   * The declared lists are read first and on their own, so a server that falls over when asked
   * for something it does not implement still has what it does declare read and pinned.
   */
  const names = Object.keys(LISTS) as Array<keyof typeof LISTS>;
  const declared = (name: keyof typeof LISTS) => Boolean((capabilities as Record<string, unknown> | undefined)?.[LISTS[name].capability]);
  const listings: Partial<Record<keyof typeof LISTS, Listing<unknown>>> = {};
  await Promise.all(
    names.filter(declared).map(async (name) => {
      const list = LISTS[name];
      listings[name] = await readDeclared<unknown>(list.method, server.name, (progress) => list.read(client, timeoutMs, progress) as Promise<Listing<unknown>>);
    }),
  );
  const undeclaredTimeout = Math.max(1, Math.min(UNDECLARED_LIST_TIMEOUT_MS, Math.floor(timeoutMs / 4)));
  await Promise.all(
    names
      .filter((name) => !declared(name))
      .map(async (name) => {
        const list = LISTS[name];
        listings[name] = await readUndeclared<unknown>(list.method, list.capability, connection, (progress) => list.read(client, undeclaredTimeout, progress) as Promise<Listing<unknown>>);
      }),
  );

  const reasons = names.flatMap((name) => {
    const partial = listings[name]?.partial;
    return partial === undefined ? [] : [partial];
  });
  return {
    protocol: readProtocol(client),
    serverInfo: readServerInfo(client),
    capabilities: capabilities ? (toJson(capabilities) as JsonObject) : undefined,
    // Clients place this in the model's system prompt, so it is part of the capability surface.
    instructions: client.getInstructions(),
    tools: (listings.tools?.items ?? []) as Tool[],
    resources: (listings.resources?.items ?? []) as Resource[],
    resourceTemplates: (listings.resourceTemplates?.items ?? []) as ResourceTemplate[],
    prompts: (listings.prompts?.items ?? []) as Prompt[],
    ...(reasons.length > 0 ? { coverage: { complete: false as const, reasons } } : {}),
  };
}
