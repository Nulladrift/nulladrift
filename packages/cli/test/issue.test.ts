/**
 * `nulladrift issue --report`: one issue per branch and lockfile, kept open while the servers drift.
 *
 * The hosts are fakes that answer the documented endpoints, and they list every open issue whoever
 * opened it, so the author check is exercised here and not left to the host's filter.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lockName, runIssue } from "../src/commands/issue";
import { EXIT_CLEAN, EXIT_INCOMPLETE } from "../src/lib/exit";
import { findingsDigest, issueMarker, issueTargetFromEnvironment, syncIssue, type IssueTarget } from "../src/report/issue";
import type { AuditReport } from "../src/report/types";

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

const DRIFT: AuditReport = {
  changes: [{ kind: "tool.description.changed", severity: "high", server: "github", member: "create_issue", summary: "description changed" }],
  unreachable: [],
  serversChecked: 2,
  lockPath: "/work/mcp.lock",
} as AuditReport;
const CLEAN: AuditReport = { changes: [], unreachable: [], serversChecked: 2, lockPath: "/work/mcp.lock" } as AuditReport;
const MAIN = issueMarker("main", "mcp.lock");

describe("where the issue goes, by CI", () => {
  it.each<[string, Record<string, string>, Partial<IssueTarget> | string]>([
    [
      "GitHub Actions, on a schedule",
      { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "schedule", GITHUB_REF: "refs/heads/main", GITHUB_REPOSITORY: "acme/web", GITHUB_TOKEN: "ghs" },
      { host: "github", api: "https://api.github.com", repo: "acme/web" },
    ],
    ["GitHub Actions, on a pull request", { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/7/merge", GITHUB_REPOSITORY: "acme/web", GITHUB_TOKEN: "ghs" }, "pull request build"],
    ["GitHub Actions with no token", { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "schedule", GITHUB_REPOSITORY: "acme/web" }, "issues: write"],
    [
      "GitLab CI, on a schedule",
      { GITLAB_CI: "true", CI_PROJECT_ID: "42", CI_API_V4_URL: "https://gitlab.acme.example/api/v4/", NULLADRIFT_GITLAB_TOKEN: "glpat" },
      { host: "gitlab", api: "https://gitlab.acme.example/api/v4", project: "42" },
    ],
    ["GitLab CI in a merge request pipeline", { GITLAB_CI: "true", CI_PROJECT_ID: "42", CI_MERGE_REQUEST_IID: "3", NULLADRIFT_GITLAB_TOKEN: "glpat" }, "pull request build"],
    ["GitLab CI with only the job token, which cannot write issues", { GITLAB_CI: "true", CI_PROJECT_ID: "42", CI_JOB_TOKEN: "x" }, "NULLADRIFT_GITLAB_TOKEN"],
    [
      "CircleCI building a GitHub repository",
      { CIRCLECI: "true", CIRCLE_REPOSITORY_URL: "git@github.com:acme/web.git", NULLADRIFT_GITHUB_TOKEN: "ghp" },
      { host: "github", repo: "acme/web" },
    ],
    ["CircleCI on a pull request", { CIRCLECI: "true", CIRCLE_PULL_REQUEST: "https://github.com/acme/web/pull/7", CIRCLE_REPOSITORY_URL: "git@github.com:acme/web.git", NULLADRIFT_GITHUB_TOKEN: "ghp" }, "pull request build"],
    [
      "Buildkite building a gitlab.com project in a subgroup",
      { BUILDKITE: "true", BUILDKITE_PULL_REQUEST: "false", BUILDKITE_REPO: "https://gitlab.com/acme/platform/web.git", NULLADRIFT_GITLAB_TOKEN: "glpat" },
      { host: "gitlab", api: "https://gitlab.com/api/v4", project: "acme%2Fplatform%2Fweb" },
    ],
    // A GitLab token is never sent to an address made from the remote's host.
    ["Jenkins on a self-managed GitLab nobody named", { JENKINS_URL: "https://ci", GIT_URL: "https://git.acme.example/acme/web.git", NULLADRIFT_GITLAB_TOKEN: "glpat" }, "NULLADRIFT_GITLAB_API_URL"],
    [
      "Azure Pipelines building a GitHub repository",
      { TF_BUILD: "True", BUILD_REASON: "Schedule", BUILD_REPOSITORY_PROVIDER: "GitHub", BUILD_REPOSITORY_URI: "https://github.com/acme/web", NULLADRIFT_GITHUB_TOKEN: "ghp" },
      { host: "github", repo: "acme/web" },
    ],
    ["Azure Repos", { TF_BUILD: "True", BUILD_REPOSITORY_PROVIDER: "TfsGit", BUILD_REPOSITORY_URI: "https://dev.azure.com/acme/web/_git/web" }, "Azure Repos is not supported"],
    ["Bitbucket Pipelines", { BITBUCKET_BUILD_NUMBER: "9", BITBUCKET_WORKSPACE: "acme", BITBUCKET_REPO_SLUG: "web" }, "Bitbucket is not supported"],
    ["a laptop", {}, "not a CI"],
    ["a token with a line break in it", { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "schedule", GITHUB_REPOSITORY: "acme/web", GITHUB_TOKEN: "ghs\nx" }, "whitespace"],
  ])("%s", (_, values, expected) => {
    const found = issueTargetFromEnvironment(env(values));
    if (typeof expected === "string") {
      expect("problem" in found && found.problem).toContain(expected);
    } else {
      expect("target" in found && found.target).toMatchObject(expected);
    }
  });
});

interface Seen {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

interface FakeIssue {
  number: number;
  body: string;
  login: string;
  pull_request?: unknown;
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

/** GitHub, as far as issues go. Lists every open issue whatever `creator` says, so the author check is this tool's. */
async function github(options: { issues?: FakeIssue[]; listStatus?: number; patchStatus?: number; self?: string } = {}) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    request.on("end", () => {
      const path = request.url ?? "/";
      seen.push({ method: request.method ?? "GET", path, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined });
      const json = (status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (path === "/user") return options.self ? json(200, { login: options.self }) : json(403, { message: "Resource not accessible by integration" });
      if (request.method === "GET" && path.startsWith("/repos/acme/web/issues?")) {
        if (options.listStatus) return json(options.listStatus, { message: "no" });
        return json(200, (options.issues ?? []).map((issue) => ({ number: issue.number, html_url: `https://github.com/acme/web/issues/${issue.number}`, body: issue.body, user: { login: issue.login }, pull_request: issue.pull_request })));
      }
      if (request.method === "POST" && path === "/repos/acme/web/issues") return json(201, { number: 31, html_url: "https://github.com/acme/web/issues/31" });
      if (request.method === "PATCH") return json(options.patchStatus ?? 200, {});
      if (request.method === "POST" && /\/comments$/.test(path)) return json(201, { id: 1 });
      return json(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const target: IssueTarget = { host: "github", api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, repo: "acme/web", token: "t" };
  return { seen, target };
}

const writes = (seen: Seen[]) => seen.filter((request) => request.method !== "GET");
const BOT = "github-actions[bot]";
const body = (report: AuditReport, marker = MAIN) => `${marker}\n<!-- nulladrift:findings ${findingsDigest(report)} -->\n`;

describe("the issue, on GitHub", () => {
  it("opens one the first time the branch drifts, titled for the branch and the lock", async () => {
    const { seen, target } = await github();
    const outcome = await syncIssue(target, { report: DRIFT, exitCode: 1, ref: "main", lock: "mcp.lock" });

    expect(outcome).toEqual({ action: "opened", label: "#31", url: "https://github.com/acme/web/issues/31" });
    const [created] = writes(seen);
    expect(created).toMatchObject({ method: "POST", path: "/repos/acme/web/issues" });
    expect(created!.body!["title"]).toBe("MCP servers no longer match mcp.lock on main");
    expect(String(created!.body!["body"])).toMatch(new RegExp(`^${body(DRIFT).replace(/[[\]]/g, "\\$&")}### 1 change`));
    // It asked for its own issues only.
    expect(seen.find((request) => request.path.startsWith("/repos/acme/web/issues?"))!.path).toContain("creator=github-actions%5Bbot%5D");
  });

  it("leaves its open issue alone while the findings are the same", async () => {
    const first = await github();
    await syncIssue(first.target, { report: DRIFT, exitCode: 1, ref: "main", lock: "mcp.lock" });
    const opened = String(writes(first.seen)[0]!.body!["body"]);

    const { seen, target } = await github({ issues: [{ number: 31, body: opened.replace(/\n/g, "\r\n"), login: BOT }] });
    expect(await syncIssue(target, { report: DRIFT, exitCode: 1, ref: "main", lock: "mcp.lock" })).toMatchObject({ action: "unchanged", label: "#31" });
    expect(writes(seen)).toEqual([]);
  });

  it("rewrites it and comments when what failed changes, since an edit notifies nobody", async () => {
    const { seen, target } = await github({ issues: [{ number: 31, body: `${body(CLEAN)}### old`, login: BOT }] });
    expect(await syncIssue(target, { report: DRIFT, exitCode: 1, ref: "main", lock: "mcp.lock" })).toMatchObject({ action: "updated", label: "#31" });
    expect(writes(seen).map(({ method, path }) => `${method} ${path}`)).toEqual(["PATCH /repos/acme/web/issues/31", "POST /repos/acme/web/issues/31/comments"]);
    expect(String(writes(seen)[1]!.body!["body"])).toContain("1 change to what your agents can reach");
  });

  it("rewrites it without a comment when only a reason's wording changed", async () => {
    const down = (reason: string) => ({ ...DRIFT, unreachable: [{ server: "slack", reason, kind: "unreachable" as const }] });
    const { seen, target } = await github({ issues: [{ number: 31, body: `${body(down("ECONNRESET"))}### old wording`, login: BOT }] });

    expect(await syncIssue(target, { report: down("timed out after 30000 ms"), exitCode: 2, ref: "main", lock: "mcp.lock" })).toMatchObject({ action: "refreshed" });
    expect(writes(seen).map(({ method }) => method)).toEqual(["PATCH"]);
  });

  it("closes it, saying why, once the servers match again", async () => {
    const { seen, target } = await github({ issues: [{ number: 31, body: `${body(DRIFT)}### 1 change`, login: BOT }] });
    expect(await syncIssue(target, { report: CLEAN, exitCode: 0, ref: "main", lock: "mcp.lock" })).toMatchObject({ action: "closed", label: "#31" });
    const [comment, close] = writes(seen);
    expect(String(comment!.body!["body"])).toContain("2 servers matched what `mcp.lock` approves");
    expect(close).toMatchObject({ method: "PATCH", path: "/repos/acme/web/issues/31", body: { state: "closed", state_reason: "completed" } });
  });

  it("writes nothing on a clean run with no issue open", async () => {
    const { seen, target } = await github();
    expect(await syncIssue(target, { report: CLEAN, exitCode: 0, ref: "main", lock: "mcp.lock" })).toEqual({ action: "none" });
    expect(writes(seen)).toEqual([]);
  });

  it("never takes a marked issue somebody else opened, and opens its own", async () => {
    const { seen, target } = await github({ issues: [{ number: 5, body: `${body(DRIFT)}### looks official`, login: "drive-by" }] });
    expect(await syncIssue(target, { report: CLEAN, exitCode: 0, ref: "main", lock: "mcp.lock" })).toEqual({ action: "none" });
    expect(await syncIssue(target, { report: DRIFT, exitCode: 1, ref: "main", lock: "mcp.lock" })).toMatchObject({ action: "opened" });
    expect(writes(seen).map(({ method, path }) => `${method} ${path}`)).toEqual(["POST /repos/acme/web/issues"]);
  });

  it("keeps a branch's and a lockfile's issue apart from the others'", async () => {
    const feature = issueMarker("feature/x", "mcp.lock");
    const other = issueMarker("main", "packages/api/mcp.lock");
    const { seen, target } = await github({
      issues: [
        { number: 8, body: `${body(DRIFT, feature)}### feature`, login: BOT },
        { number: 9, body: `${body(DRIFT, other)}### api`, login: BOT },
      ],
    });
    // A clean main closes neither: they are not main's issue for this lock.
    expect(await syncIssue(target, { report: CLEAN, exitCode: 0, ref: "main", lock: "mcp.lock" })).toEqual({ action: "none" });
    expect(writes(seen)).toEqual([]);
  });

  it("ignores pull requests, which the issues endpoint lists too", async () => {
    const { target } = await github({ issues: [{ number: 12, body: `${body(DRIFT)}### a pull request`, login: BOT, pull_request: { url: "x" } }] });
    expect(await syncIssue(target, { report: DRIFT, exitCode: 1, ref: "main", lock: "mcp.lock" })).toMatchObject({ action: "opened" });
  });

  it("opens a new one when its issue is gone between listing and editing", async () => {
    const { target } = await github({ issues: [{ number: 31, body: `${body(CLEAN)}### old`, login: BOT }], patchStatus: 404 });
    expect(await syncIssue(target, { report: DRIFT, exitCode: 1, ref: "main", lock: "mcp.lock" })).toMatchObject({ action: "opened", label: "#31" });
  });

  it.each([
    [403, "forbidden"],
    [410, "disabled"],
  ])("reports a %i on listing as %s, without throwing", async (status, action) => {
    const { target } = await github({ listStatus: status });
    expect(await syncIssue(target, { report: DRIFT, exitCode: 1, ref: "main", lock: "mcp.lock" })).toEqual({ action });
  });

  it("encodes a branch that could end the marker early", () => {
    expect(issueMarker("x-->y", "mcp.lock")).toBe("<!-- nulladrift:drift ref=x--%3Ey lock=mcp.lock -->");
  });
});

describe("the issue, on GitLab", () => {
  async function gitlab(options: { self?: number; issues?: Array<{ iid: number; description: string; author: number }> } = {}) {
    const seen: Seen[] = [];
    const server = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk: Buffer) => (raw += chunk.toString()));
      request.on("end", () => {
        const path = request.url ?? "/";
        seen.push({ method: request.method ?? "GET", path, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined });
        const json = (status: number, body: unknown) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(body));
        };
        if (path === "/user") return options.self === undefined ? json(401, {}) : json(200, { id: options.self });
        if (request.method === "GET" && path.startsWith("/projects/42/issues?")) return json(200, (options.issues ?? []).map((issue) => ({ ...issue, author: { id: issue.author } })));
        if (request.method === "POST" && path === "/projects/42/issues") return json(201, { iid: 4, web_url: "https://gitlab.com/acme/web/-/issues/4" });
        if (request.method === "PUT" || request.method === "POST") return json(200, {});
        return json(404, {});
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const target: IssueTarget = { host: "gitlab", api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, project: "42", token: "t" };
    return { seen, target };
  }

  it("opens one with a description, as its own author", async () => {
    const { seen, target } = await gitlab({ self: 77 });
    expect(await syncIssue(target, { report: DRIFT, exitCode: 1, ref: "main", lock: "mcp.lock" })).toMatchObject({ action: "opened", label: "#4" });
    expect(seen.find((request) => request.path.startsWith("/projects/42/issues?"))!.path).toContain("author_id=77");
    expect(writes(seen)[0]!.body).toMatchObject({ title: "MCP servers no longer match mcp.lock on main" });
    expect(String(writes(seen)[0]!.body!["description"])).toContain(MAIN);
  });

  it("closes its own with state_event", async () => {
    const { seen, target } = await gitlab({ self: 77, issues: [{ iid: 4, description: `${body(DRIFT)}### 1 change`, author: 77 }] });
    expect(await syncIssue(target, { report: CLEAN, exitCode: 0, ref: "main", lock: "mcp.lock" })).toMatchObject({ action: "closed" });
    expect(writes(seen).map(({ method, path }) => `${method} ${path}`)).toEqual(["POST /projects/42/issues/4/notes", "PUT /projects/42/issues/4"]);
    expect(writes(seen)[1]!.body).toEqual({ state_event: "close" });
  });

  it("touches nothing when it cannot tell who the token is", async () => {
    const { seen, target } = await gitlab({ issues: [{ iid: 4, description: `${body(DRIFT)}### 1 change`, author: 77 }] });
    expect(await syncIssue(target, { report: CLEAN, exitCode: 0, ref: "main", lock: "mcp.lock" })).toEqual({ action: "anonymous" });
    expect(writes(seen)).toEqual([]);
  });
});

describe("nulladrift issue --report", () => {
  let dir: string;
  let stderr = "";
  const REPORT = { schema: 1, tool: { name: "nulladrift", version: "x" }, lockfile: "/work/mcp.lock", serversChecked: 1, exitCode: 1, summary: {}, changes: [{ kind: "tool.added", severity: "low", server: "s", member: "t", summary: "new tool t" }], unreachable: [], steering: [], violations: [], unverified: [], unverifiedReasons: {}, partial: [], undeclared: [] };
  const write = async (report: unknown) => {
    const path = join(dir, "report.json");
    await writeFile(path, JSON.stringify(report));
    return path;
  };
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "nulladrift-issue-"));
    stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => ((stderr += chunk), true)) as typeof process.stderr.write);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses a report with no exit code, which cannot say whether to close the issue", async () => {
    const { exitCode: _, ...noExit } = REPORT;
    expect(await runIssue({ report: await write(noExit), projectRoot: dir }, env({}))).toBe(EXIT_INCOMPLETE);
    expect(stderr).toContain("no exitCode");
  });

  it("refuses to be run without a report", async () => {
    expect(await runIssue({ report: undefined, projectRoot: dir }, env({}))).toBe(EXIT_INCOMPLETE);
  });

  it("writes nothing on a pull request build, and says where the findings go instead", async () => {
    const pr = env({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/7/merge", GITHUB_REF_NAME: "7/merge", GITHUB_REPOSITORY: "acme/web", GITHUB_TOKEN: "ghs" });
    expect(await runIssue({ report: await write(REPORT), projectRoot: dir }, pr)).toBe(EXIT_CLEAN);
    expect(stderr).toContain("pull request build");
  });

  it("asks for --ref when it cannot tell the branch", async () => {
    const scheduled = env({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "schedule", GITHUB_REPOSITORY: "acme/web", GITHUB_TOKEN: "ghs" });
    expect(await runIssue({ report: await write(REPORT), projectRoot: dir }, scheduled)).toBe(EXIT_CLEAN);
    expect(stderr).toContain("--ref");
  });

  it("names the lock relative to the project, with forward slashes", () => {
    expect(lockName(join("/work", "packages", "api", "mcp.lock"), "/work")).toBe("packages/api/mcp.lock");
    expect(lockName("/elsewhere/mcp.lock", "/work")).toBe("/elsewhere/mcp.lock");
  });
});
