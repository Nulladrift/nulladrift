/**
 * One issue kept open while a branch's servers differ from what its lock approved.
 *
 * `check` on a pull request answers "may this change go in". Nothing answered "has anything changed
 * since": a server's package can be republished, or a remote server redeployed, on a day nobody
 * opens a pull request, and the only sign was a scheduled job going red, which notifies one person
 * and is read by nobody. So a scheduled run keeps an issue: opened the first time the branch
 * drifts, updated when the findings change, left alone while they do not, and closed by the first
 * run that finds everything matching again.
 *
 * Never from the process that starts the servers. The drift this exists to report is a server
 * changing under you, and that server is a child of `check`: with a token that can write issues in
 * the environment, it could read the token from its parent (`/proc/<ppid>/environ`, `ps eww`) and
 * close the issue about itself. So `check --json` audits with no token, and `issue --report`
 * delivers and starts nothing, the split `comment --report` already makes for forks.
 *
 * Two hosts, GitHub and GitLab, from their own CI or from CircleCI, Buildkite, Jenkins or Azure
 * Pipelines building a repository on either. A token from outside GitHub Actions is read only from
 * a `NULLADRIFT_*` variable, as for comments: those names are refused to every MCP server config.
 *
 * Which issue is this one's is decided by a marker naming the branch and the lockfile, on an issue
 * this token opened. The branch, because a clean run on a feature branch must not close the issue
 * a drifting default branch opened; the lockfile, because a monorepo keeps one per package. The
 * author, because anybody can open an issue with the marker in it on a public repository, and the
 * findings must not land in text that person can rewrite afterwards.
 */
import { createHash } from "node:crypto";
import { visibleControls } from "../lib/ui";
import { fitted, repositoryOnHost, trimmed } from "./comment";
import { renderMarkdownReport } from "./markdown";
import type { AuditReport } from "./types";
import { checkedLine } from "./subjects";

export interface GithubIssueTarget {
  host: "github";
  api: string;
  /** `owner/repo`. */
  repo: string;
  token: string;
}
export interface GitlabIssueTarget {
  host: "gitlab";
  /** `https://gitlab.com/api/v4`, or a self-managed instance's. */
  api: string;
  /** The project's numeric id or its path, URL-encoded once. */
  project: string;
  token: string;
}
export type IssueTarget = GithubIssueTarget | GitlabIssueTarget;

/** Open issues are read a page at a time, and only so many pages: they are filtered to this token's own. */
const PER_PAGE = 100;
const MAX_PAGES = 10;
/** GitHub refuses an issue body longer than this. GitLab takes a megabyte. */
const GITHUB_MAX_CHARS = 65_536;
const GITLAB_MAX_CHARS = 1_000_000;
const MAX_TITLE = 255;
const TIMEOUT = 10_000;

/**
 * A build of a pull request, on any CI this knows. An issue is about a branch's servers drifting;
 * a pull request's findings belong on the pull request, which is `comment`'s job.
 */
export function isPullRequestBuild(env: NodeJS.ProcessEnv): boolean {
  const set = (name: string) => (env[name] ?? "").trim() !== "";
  if (/^pull_request/.test(env["GITHUB_EVENT_NAME"] ?? "") || /^refs\/pull\//.test(env["GITHUB_REF"] ?? "")) return true;
  if (set("CI_MERGE_REQUEST_IID") || set("BITBUCKET_PR_ID") || set("SYSTEM_PULLREQUEST_PULLREQUESTID") || set("CIRCLE_PULL_REQUEST") || set("CHANGE_ID")) return true;
  if (env["BUILD_REASON"] === "PullRequest") return true;
  return set("BUILDKITE_PULL_REQUEST") && env["BUILDKITE_PULL_REQUEST"] !== "false";
}

/**
 * Where the issue goes, from whatever CI put in the environment, or why it cannot go anywhere. A
 * reason rather than null, because every one of them is a setting somebody can change.
 */
export function issueTargetFromEnvironment(env: NodeJS.ProcessEnv = process.env): { target: IssueTarget } | { problem: string } {
  if (isPullRequestBuild(env)) {
    return { problem: "this is a pull request build. The issue is for a branch whose servers drift; on a pull request, `comment` posts the findings there." };
  }
  const found = targetFrom(env);
  if ("problem" in found) return found;
  // As for comments: a token with a line break, NUL or space in it is not one a host issued, and fetch's error would quote it whole.
  return /[\s\0]/.test(found.target.token) ? { problem: "the token has whitespace in it, so it is not one a host issued." } : found;
}

function targetFrom(env: NodeJS.ProcessEnv): { target: IssueTarget } | { problem: string } {
  if (env["GITHUB_ACTIONS"] === "true") {
    const token = env["GITHUB_TOKEN"];
    const repo = env["GITHUB_REPOSITORY"] ?? "";
    if (!token) return { problem: "no GITHUB_TOKEN. Give the job `issues: write` and pass `GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}` to this step." };
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { problem: "GITHUB_REPOSITORY does not name a repository." };
    return { target: { host: "github", api: trimmed(env["GITHUB_API_URL"] ?? "https://api.github.com"), repo, token } };
  }
  if (env["GITLAB_CI"] === "true") {
    const token = env["NULLADRIFT_GITLAB_TOKEN"];
    const project = env["CI_PROJECT_ID"];
    // GitLab's own CI_JOB_TOKEN cannot write issues.
    if (!token) return { problem: "no NULLADRIFT_GITLAB_TOKEN: a token with the api scope, Reporter or above." };
    if (!project) return { problem: "CI_PROJECT_ID is not set." };
    return { target: { host: "gitlab", api: trimmed(env["CI_API_V4_URL"] ?? "https://gitlab.com/api/v4"), project: encodeURIComponent(project), token } };
  }
  if (env["BITBUCKET_BUILD_NUMBER"] !== undefined) return { problem: "Bitbucket is not supported yet; the scheduled pipeline's own failure is the signal there." };

  let repository: string | undefined;
  if (env["TF_BUILD"] === "True" || env["TF_BUILD"] === "true") {
    if (env["BUILD_REPOSITORY_PROVIDER"] === "TfsGit") return { problem: "Azure Repos is not supported yet; the scheduled pipeline's own failure is the signal there." };
    repository = env["BUILD_REPOSITORY_URI"];
  } else if (env["CIRCLECI"] === "true") repository = env["CIRCLE_REPOSITORY_URL"];
  else if (env["BUILDKITE"] === "true") repository = env["BUILDKITE_REPO"];
  else if (env["JENKINS_URL"] !== undefined) repository = env["GIT_URL"];
  else return { problem: "not a CI this knows, so there is no repository to open an issue in." };

  const where = repository ? repositoryOnHost(repository) : null;
  if (!where) return { problem: "the CI did not name the repository it is building." };
  if (where.host === "github.com" || env["NULLADRIFT_GITHUB_API_URL"]) {
    const token = env["NULLADRIFT_GITHUB_TOKEN"];
    if (!token) return { problem: "no NULLADRIFT_GITHUB_TOKEN: a GitHub token that can write issues on the repository." };
    if (!/^[\w.-]+\/[\w.-]+$/.test(where.path)) return { problem: "the repository address does not name a GitHub repository." };
    return { target: { host: "github", api: trimmed(env["NULLADRIFT_GITHUB_API_URL"] ?? "https://api.github.com"), repo: where.path, token } };
  }
  if (where.host === "bitbucket.org") return { problem: "Bitbucket is not supported yet." };
  // Never an API address made from the repository's host, which would send a GitLab token wherever the remote points.
  const named = env["NULLADRIFT_GITLAB_API_URL"];
  if (!named && where.host !== "gitlab.com") return { problem: "the repository is not on github.com or gitlab.com. Name a self-managed instance's API in NULLADRIFT_GITHUB_API_URL or NULLADRIFT_GITLAB_API_URL." };
  const token = env["NULLADRIFT_GITLAB_TOKEN"];
  if (!token) return { problem: "no NULLADRIFT_GITLAB_TOKEN: a token with the api scope, Reporter or above." };
  return { target: { host: "gitlab", api: trimmed(named ?? "https://gitlab.com/api/v4"), project: encodeURIComponent(where.path), token } };
}

interface Issue {
  id: string;
  /** `#12`, as both hosts show it. */
  label: string;
  url?: string;
  body: string;
  author: string | undefined;
}

/** What each host is asked, in one shape. Statuses come back as they are; the decisions are made once, below. */
interface Adapter {
  max: number;
  self(): Promise<string | undefined>;
  /** Open issues this account opened. */
  list(self: string, page: number): Promise<{ status: number; issues: Issue[]; more: boolean }>;
  create(title: string, body: string): Promise<{ status: number; issue?: Pick<Issue, "id" | "label" | "url"> }>;
  update(id: string, body: string): Promise<number>;
  comment(id: string, body: string): Promise<number>;
  close(id: string): Promise<number>;
}

const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body), headers: { "content-type": "application/json" } });
async function read<T>(response: Response): Promise<T | undefined> {
  return (await response.json().catch(() => undefined)) as T | undefined;
}

function github(target: GithubIssueTarget): Adapter {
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
  const issues = `/repos/${target.repo}/issues`;
  type Raw = { number?: number; html_url?: string; body?: string | null; user?: { login?: string }; pull_request?: unknown };
  return {
    max: GITHUB_MAX_CHARS,
    // A personal token can ask who it is; the workflow's own GITHUB_TOKEN cannot, and writes as github-actions[bot].
    async self() {
      const response = await call("/user").catch(() => undefined);
      const body = response?.ok ? await read<{ login?: unknown }>(response) : undefined;
      return typeof body?.login === "string" && body.login.length > 0 ? body.login : "github-actions[bot]";
    },
    async list(self, page) {
      const response = await call(`${issues}?state=open&creator=${encodeURIComponent(self)}&per_page=${PER_PAGE}&page=${page}`);
      const raw = response.ok ? ((await read<Raw[]>(response)) ?? []) : [];
      return {
        status: response.status,
        // The issues endpoint lists pull requests too.
        issues: raw
          .filter((issue) => issue.pull_request === undefined && typeof issue.number === "number")
          .map((issue) => ({ id: String(issue.number), label: `#${issue.number}`, url: issue.html_url, body: issue.body ?? "", author: issue.user?.login })),
        more: raw.length >= PER_PAGE,
      };
    },
    async create(title, body) {
      const response = await call(issues, { method: "POST", ...json({ title, body }) });
      const created = response.ok ? await read<Raw>(response) : undefined;
      return { status: response.status, issue: typeof created?.number === "number" ? { id: String(created.number), label: `#${created.number}`, url: created.html_url } : undefined };
    },
    update: async (id, body) => (await call(`${issues}/${id}`, { method: "PATCH", ...json({ body }) })).status,
    comment: async (id, body) => (await call(`${issues}/${id}/comments`, { method: "POST", ...json({ body }) })).status,
    close: async (id) => (await call(`${issues}/${id}`, { method: "PATCH", ...json({ state: "closed", state_reason: "completed" }) })).status,
  };
}

function gitlab(target: GitlabIssueTarget): Adapter {
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${target.api}${path}`, { ...init, headers: { "private-token": target.token, ...(init.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(TIMEOUT) });
  const issues = `/projects/${target.project}/issues`;
  type Raw = { iid?: number; web_url?: string; description?: string | null; author?: { id?: number } };
  return {
    max: GITLAB_MAX_CHARS,
    async self() {
      const response = await call("/user").catch(() => undefined);
      const body = response?.ok ? await read<{ id?: unknown }>(response) : undefined;
      return typeof body?.id === "number" ? String(body.id) : undefined;
    },
    async list(self, page) {
      const response = await call(`${issues}?state=opened&author_id=${encodeURIComponent(self)}&per_page=${PER_PAGE}&page=${page}`);
      const raw = response.ok ? ((await read<Raw[]>(response)) ?? []) : [];
      return {
        status: response.status,
        issues: raw
          .filter((issue) => typeof issue.iid === "number")
          .map((issue) => ({ id: String(issue.iid), label: `#${issue.iid}`, url: issue.web_url, body: issue.description ?? "", author: issue.author?.id === undefined ? undefined : String(issue.author.id) })),
        more: raw.length >= PER_PAGE,
      };
    },
    async create(title, body) {
      const response = await call(issues, { method: "POST", ...json({ title, description: body }) });
      const created = response.ok ? await read<Raw>(response) : undefined;
      return { status: response.status, issue: typeof created?.iid === "number" ? { id: String(created.iid), label: `#${created.iid}`, url: created.web_url } : undefined };
    },
    update: async (id, body) => (await call(`${issues}/${id}`, { method: "PUT", ...json({ description: body }) })).status,
    comment: async (id, body) => (await call(`${issues}/${id}/notes`, { method: "POST", ...json({ body }) })).status,
    close: async (id) => (await call(`${issues}/${id}`, { method: "PUT", ...json({ state_event: "close" }) })).status,
  };
}

/** The line that makes an issue this branch's and this lockfile's. Both encoded: a branch may contain `-->`. */
export function issueMarker(ref: string, lock: string): string {
  return `<!-- nulladrift:drift ref=${encodeURIComponent(ref)} lock=${encodeURIComponent(lock)} -->`;
}

/**
 * What the verdict was made of, as a short digest, so an issue is updated when that changes and not
 * when only a reason's wording does. An unreachable server's error text differs from night to night
 * (a reset here, a timeout there), and rewriting the issue each time would notify everybody
 * watching it about nothing.
 */
export function findingsDigest(report: AuditReport): string {
  const sorted = (rows: string[][]) => rows.map((row) => JSON.stringify(row)).sort();
  const facts = {
    changes: sorted(report.changes.map((change) => [change.kind, change.severity, change.server, change.member ?? "", change.summary])),
    violations: sorted((report.violations ?? []).map((violation) => [violation.server, violation.tool, violation.kind])),
    unreachable: sorted(report.unreachable.map((failure) => [failure.server, failure.kind])),
    partial: sorted((report.partial ?? []).map((entry) => [entry.server])),
  };
  return createHash("sha256").update(JSON.stringify(facts)).digest("hex").slice(0, 16);
}

const DIGEST_LINE = /^<!-- nulladrift:findings ([0-9a-f]{16}) -->$/m;

export type IssueOutcome =
  | { action: "opened" | "updated" | "refreshed" | "unchanged" | "closed"; label: string; url?: string }
  | { action: "none" | "forbidden" | "disabled" | "anonymous" };

export interface IssueInput {
  report: AuditReport;
  /** `check`'s exit code, from the report: 0 closes the issue, anything else keeps one open. */
  exitCode: 0 | 1 | 2;
  ref: string;
  /** The lockfile, as the job names it: relative to where it runs. */
  lock: string;
}

/**
 * Opens, updates or closes this branch's issue, and says which.
 *
 * Throws only on an answer that means the issue is not where it should be. A token that may not
 * write issues, or a repository with them turned off, is an outcome to report, not a failure: the
 * verdict is `check`'s exit code, and the scheduled job already went red on it.
 */
export async function syncIssue(target: IssueTarget, input: IssueInput): Promise<IssueOutcome> {
  const adapter = target.host === "gitlab" ? gitlab(target) : github(target);
  const marker = issueMarker(input.ref, input.lock);

  /*
   * Only an issue this token opened. A host that will not say who the token is gets nothing
   * touched: an edit could land in somebody else's issue, and a new issue every night would be
   * worse than none.
   */
  const self = await adapter.self();
  if (self === undefined) return { action: "anonymous" };

  let mine: Issue | undefined;
  for (let page = 1; page <= MAX_PAGES && mine === undefined; page += 1) {
    const listed = await adapter.list(self, page);
    if (listed.status === 403) return { action: "forbidden" };
    if (listed.status === 410) return { action: "disabled" };
    if (listed.status < 200 || listed.status >= 300) throw new Error(`could not read the issues (${listed.status})`);
    // A body edited in the browser comes back with CRLF line breaks.
    mine = listed.issues.find((issue) => issue.author === self && issue.body.replace(/\r\n/g, "\n").startsWith(`${marker}\n`));
    if (!listed.more) break;
  }

  if (input.exitCode === 0) {
    if (!mine) return { action: "none" };
    const commented = await adapter.comment(mine.id, resolvedNote(input));
    if (commented === 403) return { action: "forbidden" };
    const closed = await adapter.close(mine.id);
    if (closed === 403) return { action: "forbidden" };
    if (closed < 200 || closed >= 300) throw new Error(`could not close ${mine.label} (${closed})`);
    return { action: "closed", label: mine.label, url: mine.url };
  }

  const digest = findingsDigest(input.report);
  const report = renderMarkdownReport(input.report) ?? `### The audit did not pass\n\n\`check\` exited ${input.exitCode}. The job log has the details.`;
  const body = fitted(`${marker}\n<!-- nulladrift:findings ${digest} -->\n${report}`, adapter.max);

  if (mine) {
    const same = (text: string) => text.replace(/\r\n/g, "\n").trimEnd();
    if (same(mine.body) === same(body)) return { action: "unchanged", label: mine.label, url: mine.url };
    const changed = DIGEST_LINE.exec(mine.body)?.[1] !== digest;
    const updated = await adapter.update(mine.id, body);
    if (updated === 403) return { action: "forbidden" };
    if (updated >= 200 && updated < 300) {
      /*
       * An edited description notifies nobody, so a change in what failed gets a comment as well.
       * A change in wording alone does not.
       */
      if (changed) await adapter.comment(mine.id, changedNote(report));
      return { action: changed ? "updated" : "refreshed", label: mine.label, url: mine.url };
    }
    // Gone since it was listed: a new one rather than none.
    if (updated !== 404) throw new Error(`could not update ${mine.label} (${updated})`);
  }

  const created = await adapter.create(title(input), body);
  if (created.status === 403) return { action: "forbidden" };
  if (created.status === 410) return { action: "disabled" };
  if (created.status < 200 || created.status >= 300 || !created.issue) throw new Error(`could not open the issue (${created.status})`);
  return { action: "opened", label: created.issue.label, url: created.issue.url };
}

function title(input: IssueInput): string {
  return visibleControls(`MCP servers no longer match ${input.lock} on ${input.ref}`).slice(0, MAX_TITLE);
}

/** The report's own heading, as the comment that says it changed. */
function changedNote(report: string): string {
  const heading = report.split("\n")[0]?.replace(/^#+\s*/, "") ?? "";
  return `The findings changed on this run: ${heading}. The description above is the current list.`;
}

function resolvedNote(input: IssueInput): string {
  const servers = (input.report.pluginsChecked ?? 0) > 0 ? checkedLine(input.report) : `${input.report.serversChecked} server${input.report.serversChecked === 1 ? "" : "s"}`;
  const skipped = input.report.unreachable.length;
  return [
    "### Resolved: the servers match the lock again",
    "",
    `On this run, ${servers} matched what \`${input.lock.replace(/`/g, "")}\` approves${skipped > 0 ? `, and ${skipped} that could not be read were allowed to be` : ""}. A new issue opens if they drift again.`,
  ].join("\n");
}
