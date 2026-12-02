/**
 * Checks an evidence bundle from a Nulladrift control plane without trusting the control plane.
 *
 * The bundle is the control plane's evidence report plus, for each reading behind a change, what
 * the reading's CI provider signed: its token, the public key it verified against, and under a
 * reading token the request body exactly as it arrived. A reading token is minted for the body's
 * sha256, so the provider's signature covers the contents and not only which build sent them.
 *
 * For each reading this checks, from the bundle alone:
 *   - the key is the one the bundle names (its RFC 7638 thumbprint), from the token's issuer;
 *   - the provider's signature verifies against it;
 *   - under a reading token, the body hashes to the digest the token was minted for;
 *   - what the report says about the build (repository, ref, commit) is what the provider signed;
 *   - the reading was recorded while the token was valid.
 *
 * What it cannot check, and says so: that each archived key really was the provider's (compare it
 * with the provider's published keys), and who ruled on each change, which is the control plane's
 * record.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { claimsOf, PROVIDER_NAME, type Provider } from "./claims";
import { decodeJwt, signatureVerifies, thumbprint } from "./jws";

/** What a bundle must hold to be read. Anything beyond it is passed over, so a newer bundle still reads. */
const identity = z
  .object({
    trust: z.string(),
    issuer: z.string().optional(),
    repository: z.string().optional(),
    ref: z.string().optional(),
    sha: z.string().optional(),
  })
  .passthrough();

export const bundleSchema = z
  .object({
    format: z.literal("nulladrift-evidence/1"),
    report: z
      .object({
        organization: z.object({ name: z.string(), slug: z.string() }).passthrough(),
        from: z.string(),
        to: z.string(),
        generatedAt: z.string(),
      })
      .passthrough(),
    readings: z.array(
      z
        .object({
          id: z.string(),
          recordedAt: z.string(),
          project: z.string(),
          ref: z.string().nullable(),
          commit: z.string().nullable(),
          identity: identity.nullable(),
          changes: z.array(z.object({ server: z.string(), status: z.string() }).passthrough()),
          proof: z
            .object({
              kind: z.enum(["reading", "build"]),
              token: z.string().max(16_384),
              key: z.string(),
              bodySha256: z.string().regex(/^[0-9a-f]{64}$/),
              body: z.string().nullable(),
            })
            .nullable(),
        })
        .passthrough(),
    ),
    readingsTotal: z.number().int().nonnegative(),
    keys: z.record(z.string(), z.object({ issuer: z.string(), kid: z.string().nullable(), jwk: z.record(z.string(), z.unknown()) }).passthrough()),
  })
  .passthrough();

export type Bundle = z.infer<typeof bundleSchema>;
type BundleReading = Bundle["readings"][number];

/**
 * `contents`: the provider signed which build sent the reading and its exact bytes.
 * `build`: the provider signed which build sent it; the contents are the control plane's word.
 * `unsigned`: no token; all of it is the control plane's word.
 * `failed`: a proof is present and does not hold.
 */
export type Outcome = "contents" | "build" | "unsigned" | "failed";

export interface ReadingResult {
  id: string;
  recordedAt: string;
  project: string;
  ref: string | null;
  commit: string | null;
  changes: number;
  outcome: Outcome;
  /** Why, for `failed`; what is missing, for `build` and `unsigned`. */
  reason?: string;
  provider?: string;
  issuer?: string;
  repository?: string;
  /** When the provider minted the token: its `iat`, which the provider signed. */
  signedAt?: string;
}

/** The token was valid for minutes; the control plane's clock gets this much either side of it. */
const SKEW_SECONDS = 300;

const stripSlash = (value: string) => value.replace(/\/+$/, "");
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function audiences(payload: Record<string, unknown>): string[] {
  const aud = payload["aud"];
  return (Array.isArray(aud) ? aud : [aud]).filter((value): value is string => typeof value === "string");
}

function failed(base: Omit<ReadingResult, "outcome" | "reason">, reason: string): ReadingResult {
  return { ...base, outcome: "failed", reason };
}

/** One reading's proof, checked. Never throws. */
export function verifyReading(reading: BundleReading, keys: Bundle["keys"]): ReadingResult {
  const base = { id: reading.id, recordedAt: reading.recordedAt, project: reading.project, ref: reading.ref, commit: reading.commit, changes: reading.changes.length };
  const { proof } = reading;
  if (!proof) return { ...base, outcome: "unsigned", reason: "no CI token: what this reading says is the control plane's word" };

  const key = keys[proof.key];
  if (!key) return failed(base, `its key ${proof.key} is not in the bundle`);
  if (thumbprint(key.jwk) !== proof.key) return failed(base, "the key filed under its thumbprint is a different key");

  let jwt: ReturnType<typeof decodeJwt>;
  try {
    jwt = decodeJwt(proof.token);
  } catch (error) {
    return failed(base, `the token cannot be read: ${(error as Error).message}`);
  }
  const issuer = typeof jwt.payload["iss"] === "string" ? stripSlash(jwt.payload["iss"]) : undefined;
  if (!issuer) return failed(base, "the token names no issuer");
  const signed = { ...base, issuer };
  if (stripSlash(key.issuer) !== issuer) return failed(signed, `the token is from ${issuer}, and the key from ${stripSlash(key.issuer)}`);
  if (!signatureVerifies(jwt, key.jwk)) return failed(signed, "the provider's signature does not verify against the key");

  const claims = claimsOf(jwt.payload);
  if ("refused" in claims) return failed(signed, claims.refused);
  const provider = PROVIDER_NAME[claims.provider as Provider];
  const iat = typeof jwt.payload["iat"] === "number" ? jwt.payload["iat"] : undefined;
  const exp = typeof jwt.payload["exp"] === "number" ? jwt.payload["exp"] : undefined;
  const known = { ...signed, provider, repository: claims.repository, ...(iat === undefined ? {} : { signedAt: new Date(iat * 1000).toISOString() }) };

  // The report's account of the build against the provider's.
  const said = reading.identity;
  if (!said) return failed(known, "the report records no build for a reading the provider signed");
  if (said.issuer !== undefined && stripSlash(said.issuer) !== issuer) return failed(known, `the report says ${said.issuer}, and the provider is ${issuer}`);
  if (said.repository !== claims.repository) return failed(known, `the report says ${said.repository ?? "no repository"}, and ${provider} signed ${claims.repository}`);
  if (claims.ref !== undefined && said.ref !== claims.ref) return failed(known, `the report says ${said.ref ?? "no ref"}, and ${provider} signed ${claims.ref}`);
  if (claims.sha !== undefined && (said.sha !== claims.sha || reading.commit !== claims.sha)) {
    return failed(known, `the report says commit ${reading.commit ?? said.sha ?? "none"}, and ${provider} signed ${claims.sha}`);
  }

  // Recorded while the token was good. A reading dated outside it was not recorded when it says.
  if (iat === undefined || exp === undefined) return failed(known, "the token carries no issue or expiry time");
  const recorded = Date.parse(reading.recordedAt) / 1000;
  if (Number.isNaN(recorded)) return failed(known, "the reading has no readable time");
  if (recorded < iat - SKEW_SECONDS || recorded > exp + SKEW_SECONDS) {
    return failed(known, `recorded at ${reading.recordedAt}, while the token was valid from ${new Date(iat * 1000).toISOString()} to ${new Date(exp * 1000).toISOString()}`);
  }

  if (proof.kind === "build") return { ...known, outcome: "build", reason: `${provider} signed which build sent it, not what it contained` };

  if (proof.body === null) return failed(known, "a reading token, but the bundle leaves out the body it signed");
  const body = Buffer.from(proof.body, "base64");
  const digest = sha256(body);
  if (digest !== proof.bodySha256) return failed(known, "the body does not hash to the digest the bundle gives for it");
  if (!audiences(jwt.payload).some((audience) => audience.endsWith(`#sha256:${digest}`))) {
    return failed(known, "the token was minted for different contents than the body in the bundle");
  }
  return { ...known, outcome: "contents" };
}

export interface BundleResult {
  organization: { name: string; slug: string };
  from: string;
  to: string;
  readings: ReadingResult[];
  /** How many readings the period had; more than `readings.length` when the bundle was cut short. */
  readingsTotal: number;
  counts: Record<Outcome, number>;
  /** Each issuer whose key the bundle supplied, so the reader can compare it with what the provider publishes. */
  issuers: string[];
}

export function verifyBundle(bundle: Bundle): BundleResult {
  const readings = bundle.readings.map((reading) => verifyReading(reading, bundle.keys));
  const counts: Record<Outcome, number> = { contents: 0, build: 0, unsigned: 0, failed: 0 };
  for (const reading of readings) counts[reading.outcome] += 1;
  return {
    organization: { name: bundle.report.organization.name, slug: bundle.report.organization.slug },
    from: bundle.report.from,
    to: bundle.report.to,
    readings,
    readingsTotal: bundle.readingsTotal,
    counts,
    issuers: [...new Set(Object.values(bundle.keys).map((key) => stripSlash(key.issuer)))].sort(),
  };
}
