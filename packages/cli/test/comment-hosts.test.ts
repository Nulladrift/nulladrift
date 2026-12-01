/**
 * `check --comment` beyond GitHub Actions: GitLab, Bitbucket and Azure Repos as hosts, and
 * CircleCI, Buildkite and Jenkins as CIs that build pull requests living on a host.
 *
 * The hosts are fakes that answer the documented endpoints. They hold the comment to the same
 * rule as GitHub's: only a comment this token wrote is edited, and a marked comment somebody
 * else wrote is left alone.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { targetFromEnvironment, upsertComment, type CommentTarget } from "../src/report/comment";

const MARKER = "<!-- nulladrift:surface -->";
const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

describe("where to comment, by CI", () => {
  it.each<[string, Record<string, string>, Partial<CommentTarget> | null]>([
    [
      "GitLab CI, in a merge request pipeline",
      { GITLAB_CI: "true", CI_MERGE_REQUEST_IID: "3", CI_PROJECT_ID: "42", CI_API_V4_URL: "https://gitlab.acme.example/api/v4/", NULLADRIFT_GITLAB_TOKEN: "glpat" },
      { host: "gitlab", api: "https://gitlab.acme.example/api/v4", project: "42", mr: 3 },
    ],
    ["GitLab CI on a branch", { GITLAB_CI: "true", CI_PROJECT_ID: "42", NULLADRIFT_GITLAB_TOKEN: "glpat" }, null],
    ["GitLab CI with only the job token, which cannot write notes", { GITLAB_CI: "true", CI_MERGE_REQUEST_IID: "3", CI_PROJECT_ID: "42", CI_JOB_TOKEN: "x" }, null],
    [
      "Bitbucket Pipelines, on a pull request",
      { BITBUCKET_BUILD_NUMBER: "9", BITBUCKET_PR_ID: "5", BITBUCKET_WORKSPACE: "acme", BITBUCKET_REPO_SLUG: "web", NULLADRIFT_BITBUCKET_TOKEN: "bb" },
      { host: "bitbucket", workspace: "acme", repo: "web", pr: 5 },
    ],
    [
      "Azure Pipelines, on an Azure Repos pull request",
      { TF_BUILD: "True", BUILD_REPOSITORY_PROVIDER: "TfsGit", SYSTEM_PULLREQUEST_PULLREQUESTID: "17", SYSTEM_COLLECTIONURI: "https://dev.azure.com/acme", SYSTEM_TEAMPROJECT: "Web", BUILD_REPOSITORY_ID: "r-1", SYSTEM_ACCESSTOKEN: "a" },
      { host: "azure", collection: "https://dev.azure.com/acme/", project: "Web", repoId: "r-1", pr: 17 },
    ],
    [
      "Azure Pipelines, on a GitHub pull request",
      { TF_BUILD: "True", BUILD_REPOSITORY_PROVIDER: "GitHub", SYSTEM_PULLREQUEST_PULLREQUESTNUMBER: "12", BUILD_REPOSITORY_URI: "https://github.com/acme/web", NULLADRIFT_GITHUB_TOKEN: "g" },
      { api: "https://api.github.com", repo: "acme/web", issue: 12 },
    ],
    ["CircleCI, on a GitHub pull request", { CIRCLECI: "true", CIRCLE_PULL_REQUEST: "https://github.com/acme/web/pull/12", NULLADRIFT_GITHUB_TOKEN: "g" }, { repo: "acme/web", issue: 12 }],
    ["CircleCI, with only GITHUB_TOKEN, which a server config could reach", { CIRCLECI: "true", CIRCLE_PULL_REQUEST: "https://github.com/acme/web/pull/12", GITHUB_TOKEN: "g" }, null],
    [
      "CircleCI, on a Bitbucket pull request",
      { CIRCLECI: "true", CIRCLE_PULL_REQUEST: "https://bitbucket.org/acme/web/pull-requests/5", NULLADRIFT_BITBUCKET_TOKEN: "bb" },
      { host: "bitbucket", workspace: "acme", repo: "web", pr: 5 },
    ],
    ["Buildkite, on a GitHub pull request", { BUILDKITE: "true", BUILDKITE_PULL_REQUEST: "7", BUILDKITE_REPO: "git@github.com:acme/web.git", NULLADRIFT_GITHUB_TOKEN: "g" }, { repo: "acme/web", issue: 7 }],
    ["Buildkite, on a branch", { BUILDKITE: "true", BUILDKITE_PULL_REQUEST: "false", BUILDKITE_REPO: "git@github.com:acme/web.git", NULLADRIFT_GITHUB_TOKEN: "g" }, null],
    [
      "Buildkite, on a self-managed GitLab merge request in a subgroup, its address named",
      { BUILDKITE: "true", BUILDKITE_PULL_REQUEST: "8", BUILDKITE_REPO: "https://gitlab.acme.example/group/sub/web.git", NULLADRIFT_GITLAB_TOKEN: "glpat", NULLADRIFT_GITLAB_API_URL: "https://gitlab.acme.example/api/v4" },
      { host: "gitlab", api: "https://gitlab.acme.example/api/v4", project: "group%2Fsub%2Fweb", mr: 8 },
    ],
    // The token goes to gitlab.com or an address the job names, never one made from a repository URL's host.
    ["Jenkins, on another host with a GitLab token and no GitLab address", { JENKINS_URL: "https://ci.acme.example/", CHANGE_ID: "3", CHANGE_URL: "https://bitbucket.corp.example/projects/W/repos/web/pull-requests/3", NULLADRIFT_GITLAB_TOKEN: "glpat" }, null],
    [
      "Buildkite, on a pull request from a fork: the pipeline's repository, never the fork's",
      { BUILDKITE: "true", BUILDKITE_PULL_REQUEST: "7", BUILDKITE_REPO: "git@github.com:acme/web.git", BUILDKITE_PULL_REQUEST_REPO: "git://github.com/attacker/web.git", NULLADRIFT_GITHUB_TOKEN: "g" },
      { repo: "acme/web", issue: 7 },
    ],
    ["a token with a line break in it, which fetch would quote whole", { GITLAB_CI: "true", CI_MERGE_REQUEST_IID: "3", CI_PROJECT_ID: "42", NULLADRIFT_GITLAB_TOKEN: "glpat-x\nsecond" }, null],
    [
      "Jenkins, on a GitLab merge request",
      { JENKINS_URL: "https://ci.acme.example/", CHANGE_ID: "3", CHANGE_URL: "https://gitlab.com/group/web/-/merge_requests/3", NULLADRIFT_GITLAB_TOKEN: "glpat" },
      { host: "gitlab", api: "https://gitlab.com/api/v4", project: "group%2Fweb", mr: 3 },
    ],
    ["Jenkins, on a branch build", { JENKINS_URL: "https://ci.acme.example/", GIT_URL: "https://github.com/acme/web.git", NULLADRIFT_GITHUB_TOKEN: "g" }, null],
  ])("%s", (_, values, expected) => {
    const target = targetFromEnvironment(env(values));
    if (expected === null) expect(target).toBeNull();
    else expect(target).toMatchObject(expected);
  });
});

interface Seen {
  method: string;
  path: string;
  auth: string | undefined;
  body: string;
}
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

/** A fake host: `routes` answers by method and path, and every request is recorded. */
async function host(routes: (request: IncomingMessage, path: string, body: string) => [number, unknown]) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const path = request.url ?? "/";
      seen.push({ method: request.method ?? "GET", path, auth: (request.headers["private-token"] as string | undefined) ?? request.headers.authorization, body });
      const [status, payload] = routes(request, path, body);
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { seen, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const writes = (seen: Seen[]) => seen.filter((request) => request.method !== "GET");

describe("a GitLab merge request", () => {
  const gitlabHost = (notes: unknown[], options: { self?: number; postStatus?: number } = {}) =>
    host((request, path) => {
      if (path === "/api/v4/user") return options.self === undefined ? [401, {}] : [200, { id: options.self }];
      if (request.method === "GET" && path.startsWith("/api/v4/projects/42/merge_requests/3/notes?")) return [200, notes];
      if (request.method === "PUT") return [200, {}];
      if (request.method === "POST") return [options.postStatus ?? 201, { id: 1 }];
      return [404, {}];
    });
  const target = (base: string): CommentTarget => ({ host: "gitlab", api: `${base}/api/v4`, project: "42", mr: 3, token: "glpat" });

  it("posts a note with the token, and updates its own note on the next run", async () => {
    const empty = await gitlabHost([], { self: 7 });
    expect(await upsertComment(target(empty.base), "findings")).toBe("created");
    expect(writes(empty.seen)).toEqual([expect.objectContaining({ method: "POST", path: "/api/v4/projects/42/merge_requests/3/notes", auth: "glpat" })]);
    expect(JSON.parse(writes(empty.seen)[0]!.body).body).toBe(`${MARKER}\nfindings`);

    const again = await gitlabHost([{ id: 55, body: `${MARKER}\nold`, author: { id: 7 } }], { self: 7 });
    expect(await upsertComment(target(again.base), "findings")).toBe("updated");
    expect(writes(again.seen)).toEqual([expect.objectContaining({ method: "PUT", path: "/api/v4/projects/42/merge_requests/3/notes/55" })]);
  });

  it("leaves a marked note somebody else wrote, and system notes, alone", async () => {
    const { seen, base } = await gitlabHost(
      [
        { id: 1, body: `${MARKER}\nplanted`, author: { id: 99 } },
        { id: 2, body: `${MARKER}\nsystem`, system: true, author: { id: 7 } },
      ],
      { self: 7 },
    );
    expect(await upsertComment(target(base), "findings")).toBe("created");
    expect(writes(seen).map((request) => request.method)).toEqual(["POST"]);
  });

  it("reports a token that cannot write, rather than failing the build", async () => {
    const { base } = await gitlabHost([], { self: 7, postStatus: 403 });
    expect(await upsertComment(target(base), "findings")).toBe("forbidden");
  });
});

describe("a Bitbucket pull request", () => {
  const target = (base: string): CommentTarget => ({ host: "bitbucket", api: base, workspace: "acme", repo: "web", pr: 5, token: "bb" });

  it("reads every page, and updates its own comment", async () => {
    const { seen, base } = await host((request, path) => {
      if (path === "/user") return [200, { uuid: "{me}" }];
      if (request.method === "GET" && path.includes("page=1")) return [200, { values: [{ id: 1, content: { raw: "hello" }, user: { uuid: "{you}" } }], next: "more" }];
      if (request.method === "GET" && path.includes("page=2")) return [200, { values: [{ id: 2, content: { raw: `${MARKER}\nold` }, user: { uuid: "{me}" } }] }];
      if (request.method === "PUT") return [200, {}];
      return [404, {}];
    });
    expect(await upsertComment(target(base), "findings")).toBe("updated");
    expect(writes(seen)).toEqual([expect.objectContaining({ method: "PUT", path: "/repositories/acme/web/pullrequests/5/comments/2", auth: "Bearer bb" })]);
    expect(JSON.parse(writes(seen)[0]!.body)).toEqual({ content: { raw: `${MARKER}\nfindings` } });
  });

  it("posts a new comment when the token will not say who it is, rather than edit somebody else's", async () => {
    const { seen, base } = await host((request, path) => {
      if (path === "/user") return [403, {}];
      if (request.method === "GET") return [200, { values: [{ id: 2, content: { raw: `${MARKER}\nold` }, user: { uuid: "{someone}" } }] }];
      if (request.method === "POST") return [201, {}];
      return [404, {}];
    });
    expect(await upsertComment(target(base), "findings")).toBe("created");
    expect(writes(seen).map((request) => request.method)).toEqual(["POST"]);
  });
});

describe("an Azure Repos pull request", () => {
  const target = (base: string): CommentTarget => ({ host: "azure", collection: `${base}/acme/`, project: "Web App", repoId: "r-1", pr: 17, token: "a" });

  it("opens a thread, then edits the first comment of its own thread", async () => {
    const threads = `/acme/Web%20App/_apis/git/repositories/r-1/pullRequests/17/threads`;
    const routes = (existing: unknown[]) => (request: IncomingMessage, path: string): [number, unknown] => {
      if (path === "/acme/_apis/connectionData") return [200, { authenticatedUser: { id: "build-service" } }];
      if (request.method === "GET" && path.startsWith(threads)) return [200, { value: existing }];
      if (request.method === "POST" || request.method === "PATCH") return [200, {}];
      return [404, {}];
    };
    const first = await host(routes([]));
    expect(await upsertComment(target(first.base), "findings")).toBe("created");
    const created = JSON.parse(writes(first.seen)[0]!.body);
    expect(created).toEqual({ comments: [{ parentCommentId: 0, content: `${MARKER}\nfindings`, commentType: 1 }], status: 1 });
    expect(writes(first.seen)[0]).toMatchObject({ path: `${threads}?api-version=7.1`, auth: "Bearer a" });

    const second = await host(routes([{ id: 30, comments: [{ id: 1, content: `${MARKER}\nold`, author: { id: "build-service" } }] }, { id: 31, comments: [{ id: 1, content: `${MARKER}\nplanted`, author: { id: "someone" } }] }]));
    expect(await upsertComment(target(second.base), "findings")).toBe("updated");
    expect(writes(second.seen)).toEqual([expect.objectContaining({ method: "PATCH", path: `${threads}/30/comments/1?api-version=7.1` })]);
  });
});
