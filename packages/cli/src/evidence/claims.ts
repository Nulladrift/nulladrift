/**
 * A CI provider's token claims in one shape, as the control plane reads them.
 *
 * A copy of `claimsOf` in the control plane (server/src/ingest/build-identity.ts), so that what the
 * auditor's tool derives from a token is what the control plane derived when it recorded the
 * reading. Read by what a token carries rather than who issued it, so a self-hosted GitLab or GitHub
 * Enterprise Server is understood without a table of hostnames. Change both together.
 */

export type Provider = "github" | "gitlab" | "buildkite" | "circleci" | "bitbucket";

export interface Claims {
  provider: Provider;
  repository: string;
  ref?: string;
  sha?: string;
}

export const PROVIDER_NAME: Record<Provider, string> = {
  github: "GitHub Actions",
  gitlab: "GitLab CI",
  buildkite: "Buildkite",
  circleci: "CircleCI",
  bitbucket: "Bitbucket Pipelines",
};

const text = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);

/** The token's claims, or a reason no build can be read from them. */
export function claimsOf(payload: Record<string, unknown>): Claims | { refused: string } {
  const github = text(payload["repository"]);
  if (github) return { provider: "github", repository: github, ref: text(payload["ref"]), sha: text(payload["sha"]) };

  const gitlab = text(payload["project_path"]);
  if (gitlab) {
    const bare = text(payload["ref"]);
    const kind = text(payload["ref_type"]);
    const ref = bare === undefined ? undefined : kind === "branch" ? `refs/heads/${bare}` : kind === "tag" ? `refs/tags/${bare}` : bare;
    return { provider: "gitlab", repository: gitlab, ref, sha: text(payload["sha"]) };
  }

  const organization = text(payload["organization_slug"]);
  const pipeline = text(payload["pipeline_slug"]);
  if (organization && pipeline) {
    const tag = text(payload["build_tag"]);
    const branch = text(payload["build_branch"]);
    return {
      provider: "buildkite",
      repository: `${organization}/${pipeline}`,
      ref: tag ? `refs/tags/${tag}` : branch ? `refs/heads/${branch}` : undefined,
      sha: text(payload["build_commit"]),
    };
  }

  if (text(payload["oidc.circleci.com/project-id"])) {
    if (payload["oidc.circleci.com/ssh-rerun"] === true) return { refused: "the token is from a CircleCI job re-run with SSH, where a person had a shell with its identity" };
    const repository = text(payload["oidc.circleci.com/vcs-origin"]);
    if (!repository) return { refused: "the CircleCI token names no repository" };
    return { provider: "circleci", repository, ref: text(payload["oidc.circleci.com/vcs-ref"]) };
  }

  const bitbucket = text(payload["repositoryUuid"]);
  if (bitbucket && typeof payload["iss"] === "string" && /^https:\/\/api\.bitbucket\.org\/2\.0\/workspaces\/[^/]+\/pipelines-config\/identity\/oidc$/.test(payload["iss"])) {
    const branch = text(payload["branchName"]);
    return { provider: "bitbucket", repository: `bitbucket/${bitbucket.replace(/^\{|\}$/g, "").toLowerCase()}`, ref: branch ? `refs/heads/${branch}` : undefined };
  }

  return { refused: "the token names no repository any CI provider would" };
}
