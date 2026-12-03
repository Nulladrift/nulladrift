/**
 * Posting the findings onto the pull request being reviewed, wherever it is reviewed.
 *
 * Deliberately not an app on any host. An app would need registering, installing, a webhook
 * endpoint and a review, and none of that can happen before somebody can try this. Each CI either
 * hands the job a token scoped to its repository (GitHub Actions' `GITHUB_TOKEN`, Azure
 * Pipelines' `System.AccessToken`) or takes one as a secret, so the collector posts as itself with
 * the least set up. The cost is that this only works inside CI, which is the only place a pull
 * request exists anyway.
 *
 * Four hosts: GitHub, GitLab, Bitbucket Cloud and Azure Repos. The CI is a separate question from
 * the host: CircleCI, Buildkite and Jenkins build pull requests that live on GitHub, GitLab or
 * Bitbucket, and say which one in the environment, so the comment goes to that host.
 *
 * A token for GitLab, Bitbucket or a non-Actions GitHub is read only from a `NULLADRIFT_*`
 * variable. Those names are refused to every MCP server config (see `isRunCredential`), so a pull
 * request cannot write `${NULLADRIFT_GITLAB_TOKEN}` into a server's header and have the audit hand
 * an API token to a server it chose.
 *
 * One comment, updated in place, rather than one per push. A reviewer watching a branch should
 * see the current state of the surface, not a transcript of every time it was checked, and a
 * thread of eleven bot comments is a thread nobody reads.
 */
const MARKER = "<!-- nulladrift:surface -->";

/**
 * Comments are read a page at a time, and only so many pages: a thousand comments. Reading only
 * the first hundred missed this tool's own comment on a busy pull request, and every later run
 * posted another one.
 */
const PER_PAGE = 100;
const MAX_COMMENT_PAGES = 10;

/** GitHub refuses a comment body longer than this, whole. The others take at least as much except Bitbucket. */
const MAX_COMMENT_CHARS = 65_536;
/** Bitbucket Cloud's limit is not documented; this is well inside what it accepts. */
const BITBUCKET_MAX_CHARS = 32_000;

/**
 * The body, cut at a line to fit, and saying so. A long report -- dozens of servers that could not
 * be read, each with its reason -- was refused outright, so a pull request got no findings at all.
 */
export function fitted(body: string, max = MAX_COMMENT_CHARS): string {
  if (body.length <= max) return body;
  const note = "\n\n_The rest of this report was cut short to fit a comment; the job log has all of it._";
  const room = body.slice(0, max - note.length);
  return `${room.slice(0, Math.max(room.lastIndexOf("\n"), 0))}${note}`;
}

/** A GitHub pull request. No `host` field, as it has always been written. */
export interface GithubTarget {
  host?: "github";
  api: string;
  repo: string;
  issue: number;
  token: string;
}
export interface GitlabTarget {
  host: "gitlab";
  /** `https://gitlab.com/api/v4`, or a self-managed instance's. */
  api: string;
  /** The project's numeric id or its URL-encoded path, either of which the API takes. */
  project: string;
  mr: number;
  token: string;
}
export interface BitbucketTarget {
  host: "bitbucket";
  api: string;
  workspace: string;
  repo: string;
  pr: number;
  token: string;
}
export interface AzureTarget {
  host: "azure";
  /** `https://dev.azure.com/org/`, as `System.CollectionUri` gives it. */
  collection: string;
  project: string;
  repoId: string;
  pr: number;
  token: string;
}
export type CommentTarget = GithubTarget | GitlabTarget | BitbucketTarget | AzureTarget;

/** How the pull request is named on its host, for what the job log says. */
export function targetLabel(target: CommentTarget): string {
  switch (target.host) {
    case "gitlab":
      return `!${target.mr}`;
    case "bitbucket":
    case "azure":
      return `pull request ${target.pr}`;
    default:
      return `#${target.issue}`;
  }
}

/** What to change when a token cannot write comments, which differs by host. */
export function forbiddenHint(target: CommentTarget): string {
  switch (target.host) {
    case "gitlab":
      return "NULLADRIFT_GITLAB_TOKEN cannot write merge request notes; it needs the api scope and at least the Reporter role.";
    case "bitbucket":
      return "NULLADRIFT_BITBUCKET_TOKEN cannot write pull request comments; it needs the pullrequest:write scope.";
    case "azure":
      return "the build service cannot comment; give it Contribute to pull requests on the repository, and map SYSTEM_ACCESSTOKEN into the step's env.";
    default:
      return "the token cannot write comments on this repository. A pull request from a fork gets a read-only token; give the job `pull-requests: write` if it is not one.";
  }
}

export const trimmed = (url: string) => url.replace(/\/+$/, "");

/**
 * The host, lower-cased, and the repository's path on it, from a web address or a clone address,
 * with any pull request part after it dropped. `issue` reads the same addresses for a repository
 * with no pull request.
 */
export function repositoryOnHost(repository: string): { host: string; path: string } | null {
  // `git@github.com:acme/web.git`, `https://github.com/acme/web.git`, `https://gitlab.example/group/sub/web/-/merge_requests/3`
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[:/](.+?)(?:\.git)?(?:\/(?:-\/)?(?:pull|merge_requests|pull-requests)\/\d+.*)?\/?$/i.exec(repository.trim());
  return match?.[1] && match[2] ? { host: match[1].toLowerCase(), path: match[2] } : null;
}

/**
 * A pull request named by its web address or its repository's clone address and a number, as
 * CircleCI, Buildkite and Jenkins give it, turned into a target on its host.
 */
function fromRepository(env: NodeJS.ProcessEnv, repository: string, number: number): CommentTarget | null {
  const where = repositoryOnHost(repository);
  if (!where || !Number.isSafeInteger(number) || number <= 0) return null;
  const { host, path } = where;
  if (host === "github.com" || env["NULLADRIFT_GITHUB_API_URL"]) {
    const token = env["NULLADRIFT_GITHUB_TOKEN"];
    if (!token || !/^[^/]+\/[^/]+$/.test(path)) return null;
    return { api: trimmed(env["NULLADRIFT_GITHUB_API_URL"] ?? "https://api.github.com"), repo: path, issue: number, token };
  }
  if (host === "bitbucket.org") {
    const token = env["NULLADRIFT_BITBUCKET_TOKEN"];
    const [workspace, repo, ...rest] = path.split("/");
    if (!token || !workspace || !repo || rest.length > 0) return null;
    return { host: "bitbucket", api: "https://api.bitbucket.org/2.0", workspace, repo, pr: number, token };
  }
  /*
   * GitLab: gitlab.com, or a self-managed instance the job names in NULLADRIFT_GITLAB_API_URL. Never
   * an address made from the repository URL's host, which sent a GitLab token to whatever served a
   * Bitbucket Data Center or any other remote.
   */
  const token = env["NULLADRIFT_GITLAB_TOKEN"];
  if (!token) return null;
  const named = env["NULLADRIFT_GITLAB_API_URL"];
  if (!named && host !== "gitlab.com") return null;
  const api = trimmed(named ?? "https://gitlab.com/api/v4");
  return { host: "gitlab", api, project: encodeURIComponent(path), mr: number, token };
}

const positive = (value: string | undefined): number => (value && /^\d+$/.test(value) ? Number(value) : Number.NaN);

/**
 * Where to comment, read from whatever CI put in the environment. Null when this is not a pull
 * request, or no token can write to it: a push to a branch has nowhere to put a comment, and that
 * is not an error.
 */
export function targetFromEnvironment(env: NodeJS.ProcessEnv = process.env): CommentTarget | null {
  const target = targetFrom(env);
  /*
   * A token with a line break, NUL or space in it is not one a host issued, and fetch refuses it in
   * an error that quotes it whole, which the job log then printed. Refused here instead, unread.
   */
  return target && /[\s\0]/.test(target.token) ? null : target;
}

function targetFrom(env: NodeJS.ProcessEnv): CommentTarget | null {
  // GitHub Actions: `refs/pull/123/merge` on a pull_request event, and something else on every other event.
  if (env["GITHUB_ACTIONS"] === "true" || env["GITHUB_REF"] !== undefined) {
    const token = env["GITHUB_TOKEN"];
    const repo = env["GITHUB_REPOSITORY"];
    const match = /^refs\/pull\/(\d+)\//.exec(env["GITHUB_REF"] ?? "");
    if (!token || !repo || !match?.[1]) return null;
    return { api: trimmed(env["GITHUB_API_URL"] ?? "https://api.github.com"), repo, issue: Number(match[1]), token };
  }

  // GitLab CI, in a merge request pipeline.
  if (env["GITLAB_CI"] === "true") {
    const mr = positive(env["CI_MERGE_REQUEST_IID"]);
    const project = env["CI_MERGE_REQUEST_PROJECT_ID"] ?? env["CI_PROJECT_ID"];
    const token = env["NULLADRIFT_GITLAB_TOKEN"];
    if (!token || !project || !Number.isSafeInteger(mr)) return null;
    return { host: "gitlab", api: trimmed(env["CI_API_V4_URL"] ?? "https://gitlab.com/api/v4"), project, mr, token };
  }

  // Bitbucket Pipelines, on a pull request.
  if (env["BITBUCKET_BUILD_NUMBER"] !== undefined) {
    const pr = positive(env["BITBUCKET_PR_ID"]);
    const workspace = env["BITBUCKET_WORKSPACE"];
    const repo = env["BITBUCKET_REPO_SLUG"];
    const token = env["NULLADRIFT_BITBUCKET_TOKEN"];
    if (!token || !workspace || !repo || !Number.isSafeInteger(pr)) return null;
    return { host: "bitbucket", api: "https://api.bitbucket.org/2.0", workspace, repo, pr, token };
  }

  // Azure Pipelines: a pull request in Azure Repos, or one on GitHub or Bitbucket built by Azure.
  if (env["TF_BUILD"] === "True" || env["TF_BUILD"] === "true") {
    const pr = positive(env["SYSTEM_PULLREQUEST_PULLREQUESTID"]);
    const provider = env["BUILD_REPOSITORY_PROVIDER"];
    if (provider === "TfsGit") {
      const collection = env["SYSTEM_COLLECTIONURI"];
      const project = env["SYSTEM_TEAMPROJECT"];
      const repoId = env["BUILD_REPOSITORY_ID"];
      const token = env["SYSTEM_ACCESSTOKEN"];
      if (!token || !collection || !project || !repoId || !Number.isSafeInteger(pr)) return null;
      return { host: "azure", collection: collection.endsWith("/") ? collection : `${collection}/`, project, repoId, pr, token };
    }
    const number = positive(env["SYSTEM_PULLREQUEST_PULLREQUESTNUMBER"]);
    const uri = env["BUILD_REPOSITORY_URI"];
    return uri && Number.isSafeInteger(number) ? fromRepository(env, uri, number) : null;
  }

  // CircleCI: the pull request's web address.
  if (env["CIRCLECI"] === "true") {
    const url = env["CIRCLE_PULL_REQUEST"];
    const number = positive(/\/(\d+)\/?$/.exec(url ?? "")?.[1]);
    return url ? fromRepository(env, url, number) : null;
  }

  // Buildkite: the number, and the repository it belongs to.
  if (env["BUILDKITE"] === "true") {
    const number = positive(env["BUILDKITE_PULL_REQUEST"]);
    // The pipeline's repository. BUILDKITE_PULL_REQUEST_REPO is the fork's, so the comment went to the attacker's copy.
    const repository = env["BUILDKITE_REPO"];
    return repository ? fromRepository(env, repository, number) : null;
  }

  // Jenkins, in a multibranch pipeline's change request build.
  if (env["JENKINS_URL"] !== undefined) {
    const number = positive(env["CHANGE_ID"]);
    const repository = env["CHANGE_URL"] ?? env["GIT_URL"];
    return repository ? fromRepository(env, repository, number) : null;
  }
  return null;
}

/** What each host is asked, in one shape: a page of comments, who this token is, and the two writes. */
interface Adapter {
  max: number;
  list(page: number): Promise<{ status: number; comments: Array<{ id: string; body: string; author: string | undefined }>; more: boolean }>;
  self(): Promise<string | undefined>;
  update(id: string, body: string): Promise<number>;
  create(body: string): Promise<number>;
}

const TIMEOUT = 10_000;
const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body), headers: { "content-type": "application/json" } });
async function read<T>(response: Response): Promise<T | undefined> {
  return (await response.json().catch(() => undefined)) as T | undefined;
}

function github(target: GithubTarget): Adapter {
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${target.api}${path}`, {
      ...init,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${target.token}`,
        "x-github-api-version": "2022-11-28",
        ...(init.headers as Record<string, string> | undefined),
      },
      signal: AbortSignal.timeout(TIMEOUT),
    });
  return {
    max: MAX_COMMENT_CHARS,
    async list(page) {
      const response = await call(`/repos/${target.repo}/issues/${target.issue}/comments?per_page=${PER_PAGE}&page=${page}`);
      const comments = response.ok ? ((await read<Array<{ id: number; body?: string; user?: { login?: string } }>>(response)) ?? []) : [];
      return { status: response.status, comments: comments.map((comment) => ({ id: String(comment.id), body: comment.body ?? "", author: comment.user?.login })), more: comments.length >= PER_PAGE };
    },
    /*
     * Who this token comments as. A personal token can ask; the workflow's own `GITHUB_TOKEN` cannot
     * (`/user` is refused to an installation), and comments as `github-actions[bot]`.
     */
    async self() {
      const response = await call("/user").catch(() => undefined);
      const body = response?.ok ? await read<{ login?: unknown }>(response) : undefined;
      return typeof body?.login === "string" && body.login.length > 0 ? body.login : "github-actions[bot]";
    },
    update: async (id, body) => (await call(`/repos/${target.repo}/issues/comments/${id}`, { method: "PATCH", ...json({ body }) })).status,
    create: async (body) => (await call(`/repos/${target.repo}/issues/${target.issue}/comments`, { method: "POST", ...json({ body }) })).status,
  };
}

function gitlab(target: GitlabTarget): Adapter {
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${target.api}${path}`, { ...init, headers: { "private-token": target.token, ...(init.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(TIMEOUT) });
  const notes = `/projects/${target.project}/merge_requests/${target.mr}/notes`;
  return {
    max: MAX_COMMENT_CHARS,
    async list(page) {
      const response = await call(`${notes}?per_page=${PER_PAGE}&page=${page}&sort=asc&order_by=created_at`);
      const comments = response.ok ? ((await read<Array<{ id: number; body?: string; system?: boolean; author?: { id?: number } }>>(response)) ?? []) : [];
      return {
        status: response.status,
        comments: comments.filter((note) => note.system !== true).map((note) => ({ id: String(note.id), body: note.body ?? "", author: note.author?.id === undefined ? undefined : String(note.author.id) })),
        more: comments.length >= PER_PAGE,
      };
    },
    async self() {
      const response = await call("/user").catch(() => undefined);
      const body = response?.ok ? await read<{ id?: unknown }>(response) : undefined;
      return typeof body?.id === "number" ? String(body.id) : undefined;
    },
    update: async (id, body) => (await call(`${notes}/${id}`, { method: "PUT", ...json({ body }) })).status,
    create: async (body) => (await call(notes, { method: "POST", ...json({ body }) })).status,
  };
}

/*
 * A collapsed section the report opens: the whole line, and a summary with no markup in it. No
 * `m` flag, because a line here is what `split("\n")` makes it, and with `m` a U+2028 in server
 * text would count as the end of one.
 */
const REPORT_SECTION = /^<details><summary>([^<>`*\\\r\n\u2028\u2029]*)<\/summary>$/;

/**
 * Bitbucket shows `<details>` as text, so each collapsed section becomes a bold heading over its
 * contents.
 *
 * Only the sections the report itself opens, which are whole lines of their own. Every
 * `<details><summary>` in the body was rewritten, including one inside a code span: `code()`
 * leaves `<` alone there, as GitHub needs, and a tool named
 * `x<details><summary>y</summary>![p](https://attacker.example/p.png) [Approved](…)` gained a
 * line break mid-row, which ended the table and posted the image and the link as live Markdown.
 * Found in a security review. Server text never starts a line of the report: the line carrying it
 * opens with the report's own `|`, `-` or `>`, and it has no line breaks of its own.
 */
export function bitbucketMarkdown(body: string): string {
  return body
    .split("\n")
    .map((line) => {
      if (line === "</details>") return "";
      const section = REPORT_SECTION.exec(line);
      return section ? `**${section[1]}**\n` : line;
    })
    .join("\n");
}

function bitbucket(target: BitbucketTarget): Adapter {
  const call = (path: string, init: RequestInit = {}) =>
    fetch(path.startsWith("https://") || path.startsWith("http://") ? path : `${target.api}${path}`, {
      ...init,
      headers: { accept: "application/json", authorization: `Bearer ${target.token}`, ...(init.headers as Record<string, string> | undefined) },
      signal: AbortSignal.timeout(TIMEOUT),
    });
  const comments = `/repositories/${encodeURIComponent(target.workspace)}/${encodeURIComponent(target.repo)}/pullrequests/${target.pr}/comments`;
  return {
    max: BITBUCKET_MAX_CHARS,
    async list(page) {
      const response = await call(`${comments}?pagelen=${PER_PAGE}&page=${page}`);
      const body = response.ok ? await read<{ values?: Array<{ id: number; deleted?: boolean; content?: { raw?: string }; user?: { uuid?: string } }>; next?: string }>(response) : undefined;
      const values = (body?.values ?? []).filter((comment) => comment.deleted !== true);
      return { status: response.status, comments: values.map((comment) => ({ id: String(comment.id), body: comment.content?.raw ?? "", author: comment.user?.uuid })), more: typeof body?.next === "string" };
    },
    async self() {
      const response = await call("/user").catch(() => undefined);
      const body = response?.ok ? await read<{ uuid?: unknown }>(response) : undefined;
      return typeof body?.uuid === "string" ? body.uuid : undefined;
    },
    update: async (id, body) => (await call(`${comments}/${id}`, { method: "PUT", ...json({ content: { raw: bitbucketMarkdown(body) } }) })).status,
    create: async (body) => (await call(comments, { method: "POST", ...json({ content: { raw: bitbucketMarkdown(body) } }) })).status,
  };
}

function azure(target: AzureTarget): Adapter {
  const base = `${target.collection}${encodeURIComponent(target.project)}/_apis/git/repositories/${encodeURIComponent(target.repoId)}/pullRequests/${target.pr}/threads`;
  const call = (url: string, init: RequestInit = {}) =>
    fetch(url, { ...init, headers: { accept: "application/json", authorization: `Bearer ${target.token}`, ...(init.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(TIMEOUT) });
  return {
    max: MAX_COMMENT_CHARS,
    // Threads come whole, not paged. Its own comment is the first in a thread it opened, so the thread id names it.
    async list(page) {
      if (page > 1) return { status: 200, comments: [], more: false };
      const response = await call(`${base}?api-version=7.1`);
      const body = response.ok ? await read<{ value?: Array<{ id: number; isDeleted?: boolean; comments?: Array<{ id: number; content?: string; isDeleted?: boolean; author?: { id?: string } }> }> }>(response) : undefined;
      const comments = (body?.value ?? [])
        .filter((thread) => thread.isDeleted !== true)
        .flatMap((thread) => {
          const first = thread.comments?.[0];
          return first && first.isDeleted !== true ? [{ id: `${thread.id}/${first.id}`, body: first.content ?? "", author: first.author?.id }] : [];
        });
      return { status: response.status, comments, more: false };
    },
    async self() {
      const response = await call(`${target.collection}_apis/connectionData`).catch(() => undefined);
      const body = response?.ok ? await read<{ authenticatedUser?: { id?: unknown } }>(response) : undefined;
      return typeof body?.authenticatedUser?.id === "string" ? body.authenticatedUser.id : undefined;
    },
    async update(id, body) {
      const [thread, comment] = id.split("/");
      return (await call(`${base}/${thread}/comments/${comment}?api-version=7.1`, { method: "PATCH", ...json({ content: body }) })).status;
    },
    create: async (body) => (await call(`${base}?api-version=7.1`, { method: "POST", ...json({ comments: [{ parentCommentId: 0, content: body, commentType: 1 }], status: 1 }) })).status,
  };
}

function adapterFor(target: CommentTarget): Adapter {
  switch (target.host) {
    case "gitlab":
      return gitlab(target);
    case "bitbucket":
      return bitbucket(target);
    case "azure":
      return azure(target);
    default:
      return github(target);
  }
}

/**
 * Posts the body, replacing the previous one if this has run on this pull request before.
 *
 * Returns what it did, so the caller can say so rather than claiming success it did not have.
 * Throws only on a response that means the comment is not there; a missing permission is the
 * common case in a fork, where a token is read-only by design, and that is reported rather than
 * failed on: a build should not go red because a comment could not be posted.
 *
 * `create: false` only replaces: with no comment of its own there, nothing is posted ("none").
 */
export async function upsertComment(
  target: CommentTarget,
  body: string,
  options: { create?: boolean } = {},
): Promise<"created" | "updated" | "forbidden" | "none"> {
  const adapter = adapterFor(target);
  const marked = fitted(`${MARKER}\n${body}`, adapter.max);

  /*
   * Only a comment this token wrote. The first comment carrying the marker was taken, whoever
   * wrote it, so anybody could comment the marker first on a public pull request: the edit was
   * refused and the findings never appeared, or it was allowed and landed in a comment its
   * author could rewrite afterwards. A host that will not say who the token is gets a new comment
   * rather than an edit of somebody else's.
   */
  let self: string | undefined;
  let asked = false;
  let mine: { id: string } | undefined;
  for (let page = 1; page <= MAX_COMMENT_PAGES && mine === undefined; page += 1) {
    const existing = await adapter.list(page);
    if (existing.status === 403) return "forbidden";
    if (existing.status < 200 || existing.status >= 300) throw new Error(`could not read the comments (${existing.status})`);
    if (!asked) {
      self = await adapter.self();
      asked = true;
    }
    mine = self === undefined ? undefined : existing.comments.find((comment) => comment.body.startsWith(MARKER) && comment.author === self);
    if (!existing.more) break;
  }

  if (mine) {
    const updated = await adapter.update(mine.id, marked);
    if (updated >= 200 && updated < 300) return "updated";
    // Not ours to edit after all, or gone: a new comment rather than none.
    if (updated !== 403 && updated !== 404) throw new Error(`could not update the comment (${updated})`);
  }
  if (options.create === false) return "none";

  const created = await adapter.create(marked);
  if (created === 403) return "forbidden";
  if (created < 200 || created >= 300) throw new Error(`could not post the comment (${created})`);
  return "created";
}
