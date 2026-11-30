/**
 * Outward-facing URLs.
 *
 * Both are deliberately unset. A `helpUri` lands in GitHub code scanning as a clickable "learn
 * more" on every finding, and a telemetry endpoint is a host we ask permission to talk to --
 * pointing either at something that does not resolve is worse than omitting it. Set them when
 * the repository is public and the collector exists; the code already handles both states, and
 * tests cover the omission.
 */

/**
 * Public repository, used for SARIF `informationUri` / `helpUri`.
 *
 * Settable without a code change: `NULLADRIFT_DOCS_URL` wins, so the links can be turned on by
 * configuration the moment the repository is public. The built-in default stays unset until
 * then -- a `helpUri` is a clickable "learn more" on every finding in a security dashboard, and
 * a 404 there is worse than no link.
 */
const BUILT_IN_DOCS_URL: string | undefined = undefined;

export function publishedDocsUrl(): string | undefined {
  const override = process.env["NULLADRIFT_DOCS_URL"];
  return override !== undefined && override !== "" ? override.replace(/\/+$/, "") : BUILT_IN_DOCS_URL;
}

/** Where opt-in drift counts are sent. Telemetry is unavailable while this is undefined. */
const DEFAULT_TELEMETRY_ENDPOINT: string | undefined = undefined;

function configuredTelemetryEndpoint(): string | undefined {
  const override = process.env["NULLADRIFT_TELEMETRY_ENDPOINT"];
  return override !== undefined && override !== "" ? override : DEFAULT_TELEMETRY_ENDPOINT;
}

/**
 * Why the configured endpoint will not be used, or undefined when it will (or none is set).
 *
 * The README promises reports go over HTTPS, and the override took any string, so an `http://`
 * collector carried the install id and the counts in the clear. The rule is `push`'s: https, or
 * http to this machine for a local collector, and no credentials in the address. The reason names
 * the scheme and never echoes the address, which is the part that could hold a secret.
 */
export function telemetryEndpointProblem(): string | undefined {
  const configured = configuredTelemetryEndpoint();
  if (configured === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    return "the telemetry endpoint is not a URL";
  }
  if (url.username !== "" || url.password !== "") return "the telemetry endpoint carries credentials";
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return undefined;
  return `the telemetry endpoint has to be https (http only on this machine), not ${url.protocol}`;
}

/**
 * Read per call rather than captured at import, so a test (or an operator running their own
 * collector) can point it somewhere without reloading the module graph. An endpoint refused by
 * `telemetryEndpointProblem` is no endpoint: nothing is sent, and nothing is minted for it.
 */
export function telemetryEndpoint(): string | undefined {
  return telemetryEndpointProblem() === undefined ? configuredTelemetryEndpoint() : undefined;
}

export function helpUriFor(anchor: string): string | undefined {
  const base = publishedDocsUrl();
  return base === undefined ? undefined : `${base}/blob/main/docs/lockfile.md#${anchor}`;
}
