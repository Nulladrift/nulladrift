/**
 * Asking the CI provider to vouch for this build.
 *
 * A reading names its own ref and commit, and the control plane can only take the request's word
 * for them -- so anyone holding the collector token could report any branch as clean. GitHub
 * Actions and GitLab CI will each mint a short-lived identity token for a job, signed by the
 * provider, with the repository, ref and commit filled in by the provider rather than the job.
 * Sending it lets the control plane believe a reading's account of itself on the provider's word.
 *
 * Optional, and never a reason to fail. No token means the reading is recorded as unverified,
 * which is what every reading was before this existed; whether that blocks is the organization's
 * policy, decided on the control plane.
 */
import { execFile } from "node:child_process";

/** The header the control plane reads it from. Kept in step with the server by hand: two repos. */
export const BUILD_TOKEN_HEADER = "nulladrift-build-token";

/** What the token must be minted for. The control plane checks it, so a token for another service is refused. */
export const DEFAULT_AUDIENCE = "nulladrift";

/**
 * Where a token minted for one reading's exact bytes goes. Kept in step with the server by hand.
 *
 * The build token says which build sent a reading, not what it said: anyone holding it for its
 * few minutes, with the collector token, could send other contents as that build. This one is
 * the same provider-signed token, minted for an audience that carries the sha256 of the request
 * body, so the provider's signature covers the bytes too. Both are sent, because a control plane
 * from before 0.7.0 knows only the build token.
 */
export const READING_TOKEN_HEADER = "nulladrift-reading-token";

/** The audience a reading token is minted for. Must match the control plane's, byte for byte. */
export function readingAudience(base: string, digest: string): string {
  return `${base.replace(/\/+$/, "")}#sha256:${digest}`;
}

/**
 * Whom a reading token is for: `NULLADRIFT_BUILD_AUDIENCE` when it is set, which the control
 * plane accepts too, and otherwise the origin of the address being pushed to. Naming the control
 * plane is what stops a token sent to one being replayed against another; the build token's fixed
 * `nulladrift` could be.
 */
export function readingAudienceBase(apiUrl: string, env: NodeJS.ProcessEnv = process.env): string {
  return env["NULLADRIFT_BUILD_AUDIENCE"] || new URL(apiUrl).origin;
}

export type BuildToken = { token: string; source: "github-actions" | "buildkite" | "circleci" | "environment" };

/** Said once, in the push output, when a token could have been sent and was not. */
export type BuildTokenHint = { hint: string };

export interface AcquireOptions {
  env?: NodeJS.ProcessEnv;
  /**
   * The control plane's address. A build token is minted for its origin, which is what the
   * control plane expects unless NULLADRIFT_BUILD_AUDIENCE names something else on both sides.
   */
  apiUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Runs a CI agent's command and returns its stdout. Swappable for tests, which have no agent. */
  run?: (command: string, args: string[], timeoutMs: number) => Promise<string>;
}

/** A command run without a shell, its output read, its time bounded. */
function runCommand(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
  });
}

/** Three base64url parts: the shape of a JWT, and nothing a command's error message would have. */
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * A token from a CI agent's own command, for an audience of this tool's choosing.
 *
 * Buildkite (`buildkite-agent oidc request-token`) and CircleCI (`circleci run oidc get`) both mint
 * on request inside the job, so, like GitHub Actions, they can mint for a reading's sha256 and
 * sign its contents as well as its build.
 */
async function fromAgent(source: "buildkite" | "circleci", audience: string, options: AcquireOptions): Promise<BuildToken | BuildTokenHint> {
  const command = source === "buildkite" ? "buildkite-agent" : "circleci";
  const args = source === "buildkite" ? ["oidc", "request-token", "--audience", audience] : ["run", "oidc", "get", "--claims", JSON.stringify({ aud: audience })];
  const name = source === "buildkite" ? "Buildkite" : "CircleCI";
  try {
    const token = (await (options.run ?? runCommand)(command, args, options.timeoutMs ?? 10_000)).trim();
    if (!JWT.test(token)) return { hint: `${name} returned no identity token` };
    return { token, source };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { hint: code === "ENOENT" ? `\`${command}\` is not on this job's PATH, so ${name} could not mint an identity token` : `${name} would not mint an identity token: ${(error as Error).message}` };
  }
}

/**
 * The token for this build, a hint about how to get one, or nothing at all outside CI.
 *
 * `NULLADRIFT_ID_TOKEN` comes first, because it is the one somebody set on purpose: GitLab's
 * `id_tokens:` puts a token in a variable of your choosing, and any other provider can do the
 * same. GitHub Actions is asked directly, which works only when the job has
 * `permissions: id-token: write` -- the request URL is absent otherwise, and that absence is the
 * one case worth a hint, since the fix is a single line in the workflow.
 */
export async function acquireBuildToken(options: AcquireOptions = {}): Promise<BuildToken | BuildTokenHint | undefined> {
  const env = options.env ?? process.env;
  const explicit = env["NULLADRIFT_ID_TOKEN"];
  if (explicit) return { token: explicit, source: "environment" };
  const audience = buildAudience(options.apiUrl, env);
  if (env["BUILDKITE"] === "true") return fromAgent("buildkite", audience, options);
  if (env["CIRCLECI"] === "true") return fromAgent("circleci", audience, options);
  /*
   * Bitbucket mints a step's token before it runs, with the workspace as an audience: the token an
   * AWS role or any other relying party set up for that workspace accepts. So it is never sent on
   * its own initiative. A step that adds this control plane's audience (`oidc: audiences:`) and
   * hands the token over in NULLADRIFT_ID_TOKEN is the opt-in, above.
   */
  if (env["BITBUCKET_BUILD_NUMBER"] !== undefined) {
    return env["BITBUCKET_STEP_OIDC_TOKEN"]
      ? { hint: `Bitbucket's step token is not sent unasked; add \`oidc: audiences: [${audience}]\` to the step and pass the token as NULLADRIFT_ID_TOKEN` }
      : undefined;
  }

  if (env["GITHUB_ACTIONS"] !== "true") return undefined;
  return fromGithubActions(audience, env, options);
}

/**
 * Whom a build token is for: NULLADRIFT_BUILD_AUDIENCE when it is set, else the control plane's
 * origin, as it expects. `||`, not `??`: a workflow's `${{ vars.X }}` for an unset variable is the
 * empty string, which asked GitHub for a token with an empty audience. `nulladrift`, the audience
 * before 0.27.1, only when there is no address to take an origin from.
 */
export function buildAudience(apiUrl: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env["NULLADRIFT_BUILD_AUDIENCE"];
  if (configured) return configured;
  if (apiUrl) {
    try {
      return new URL(apiUrl).origin;
    } catch {
      // An address push already refuses; nothing better to mint for.
    }
  }
  return DEFAULT_AUDIENCE;
}

/**
 * A token minted for this reading's bytes, where the CI mints one for any audience the job asks:
 * GitHub Actions, Buildkite and CircleCI. Nothing elsewhere: GitLab's `id_tokens:`, Bitbucket's
 * step token, and any token handed over in `NULLADRIFT_ID_TOKEN`, are minted before the job runs,
 * for an audience fixed outside it, so they cannot carry a hash of what the job went on to find.
 */
export async function acquireReadingToken(audience: string, options: AcquireOptions = {}): Promise<BuildToken | BuildTokenHint | undefined> {
  const env = options.env ?? process.env;
  if (env["BUILDKITE"] === "true") return fromAgent("buildkite", audience, options);
  if (env["CIRCLECI"] === "true") return fromAgent("circleci", audience, options);
  if (env["GITHUB_ACTIONS"] !== "true") return undefined;
  return fromGithubActions(audience, env, options);
}

async function fromGithubActions(audience: string, env: NodeJS.ProcessEnv, options: AcquireOptions): Promise<BuildToken | BuildTokenHint> {
  const requestUrl = env["ACTIONS_ID_TOKEN_REQUEST_URL"];
  const requestToken = env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
  if (!requestUrl || !requestToken) {
    return { hint: "add `permissions: id-token: write` to this job so the reading can prove which build sent it" };
  }

  try {
    const url = new URL(requestUrl);
    url.searchParams.set("audience", audience);
    const response = await (options.fetch ?? fetch)(url, {
      headers: { authorization: `bearer ${requestToken}`, accept: "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    if (!response.ok) return { hint: `GitHub Actions would not mint an identity token (HTTP ${response.status})` };
    const body = (await response.json()) as { value?: unknown };
    if (typeof body.value !== "string" || body.value.length === 0) return { hint: "GitHub Actions returned no identity token" };
    return { token: body.value, source: "github-actions" };
  } catch (error) {
    return { hint: `could not reach GitHub Actions for an identity token: ${(error as Error).message}` };
  }
}
