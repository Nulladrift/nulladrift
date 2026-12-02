/**
 * `verify-evidence`: an evidence bundle checked with nothing but the bundle.
 *
 * Real keys and real signatures, made here with node:crypto for each algorithm family CI providers
 * use, and bundles shaped as the control plane writes them (nulladrift-app
 * server/src/routes/api/evidence.ts). Every way a bundle can lie is tried: other contents, another
 * key, a key filed under the wrong name, a report that disagrees with the provider, a time the
 * token was not valid at.
 */
import { constants, createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runVerifyEvidence } from "../src/commands/verify-evidence";
import { claimsOf } from "../src/evidence/claims";
import { decodeJwt, signatureVerifies, thumbprint } from "../src/evidence/jws";
import { verifyBundle, verifyReading, type Bundle } from "../src/evidence/verify";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE } from "../src/lib/exit";

const GITHUB = "https://token.actions.githubusercontent.com";
const BASE = "https://api.nulladrift.example";
const RECORDED = "2026-11-03T09:14:30.000Z";
const IAT = Date.parse("2026-11-03T09:14:00.000Z") / 1000;

type Family = "ES256" | "RS256" | "PS256";

function keyPair(family: Family): { privateKey: KeyObject; jwk: Record<string, unknown> } {
  const { privateKey, publicKey } = family === "ES256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { privateKey, jwk: publicKey.export({ format: "jwk" }) as Record<string, unknown> };
}

function jwt(family: Family, privateKey: KeyObject, payload: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode({ alg: family, kid: "k1", ...header })}.${encode(payload)}`;
  const signature =
    family === "ES256"
      ? sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" })
      : family === "PS256"
        ? sign("sha256", Buffer.from(input), { key: privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST })
        : sign("sha256", Buffer.from(input), privateKey);
  return `${input}.${signature.toString("base64url")}`;
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const GITHUB_CLAIMS = { iss: GITHUB, repository: "acme/web", ref: "refs/heads/main", sha: "4f2c1a9e", event_name: "push", iat: IAT, exp: IAT + 300 };

/** A bundle with one reading, signed as GitHub Actions signs a reading token, unless told otherwise. */
function bundleWith(
  options: {
    family?: Family;
    claims?: Record<string, unknown>;
    kind?: "reading" | "build";
    body?: string;
    identity?: Bundle["readings"][number]["identity"];
    commit?: string | null;
    recordedAt?: string;
    proof?: null;
  } = {},
): { bundle: Bundle; privateKey: KeyObject; jwk: Record<string, unknown> } {
  const family = options.family ?? "ES256";
  const { privateKey, jwk } = keyPair(family);
  const body = Buffer.from(options.body ?? '{"project":"web","servers":[]}');
  const digest = sha256(body);
  const kind = options.kind ?? "reading";
  const claims = options.claims ?? GITHUB_CLAIMS;
  const token = jwt(family, privateKey, { ...claims, aud: kind === "reading" ? `${BASE}#sha256:${digest}` : "nulladrift" });
  const id = thumbprint(jwk)!;
  const bundle: Bundle = {
    format: "nulladrift-evidence/1",
    report: { organization: { name: "Acme", slug: "acme" }, from: "2026-10-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z", generatedAt: "2026-12-02T10:00:00.000Z" },
    readings: [
      {
        id: "r1",
        recordedAt: options.recordedAt ?? RECORDED,
        project: "web",
        ref: "main",
        commit: options.commit === undefined ? "4f2c1a9e" : options.commit,
        identity:
          options.identity === undefined
            ? { trust: "verified", issuer: GITHUB, repository: "acme/web", ref: "refs/heads/main", sha: "4f2c1a9e", boundToReading: kind === "reading" }
            : options.identity,
        changes: [{ id: "d1", server: "payments", status: "accepted" }],
        proof:
          options.proof === null
            ? null
            : { kind, token, key: id, bodySha256: digest, body: kind === "reading" ? body.toString("base64") : null },
      },
    ],
    readingsTotal: 1,
    keys: { [id]: { issuer: (claims["iss"] as string) ?? GITHUB, kid: "k1", jwk } },
  };
  return { bundle, privateKey, jwk };
}

const only = (bundle: Bundle) => verifyReading(bundle.readings[0]!, bundle.keys);

describe("checking one reading", () => {
  it.each(["ES256", "RS256", "PS256"] as const)("accepts contents a provider signed with %s", (family) => {
    const { bundle } = bundleWith({ family });
    expect(only(bundle)).toMatchObject({
      outcome: "contents",
      provider: "GitHub Actions",
      repository: "acme/web",
      issuer: GITHUB,
      signedAt: "2026-11-03T09:14:00.000Z",
    });
  });

  it("refuses a body that does not hash to what the bundle says", () => {
    const { bundle } = bundleWith();
    bundle.readings[0]!.proof!.body = Buffer.from('{"project":"web","servers":[1]}').toString("base64");
    expect(only(bundle)).toMatchObject({ outcome: "failed", reason: "the body does not hash to the digest the bundle gives for it" });
  });

  it("refuses other contents, even with their digest written in beside them", () => {
    // The tampering that matters: new bytes and their own hash. Only the provider's signature knows.
    const { bundle } = bundleWith();
    const other = Buffer.from('{"project":"web","servers":["edited"]}');
    bundle.readings[0]!.proof!.body = other.toString("base64");
    bundle.readings[0]!.proof!.bodySha256 = sha256(other);
    expect(only(bundle)).toMatchObject({ outcome: "failed", reason: "the token was minted for different contents than the body in the bundle" });
  });

  it("refuses a token another key signed", () => {
    const { bundle } = bundleWith();
    const { jwk } = keyPair("ES256");
    const id = thumbprint(jwk)!;
    bundle.keys = { [id]: { issuer: GITHUB, kid: "k1", jwk } };
    bundle.readings[0]!.proof!.key = id;
    expect(only(bundle)).toMatchObject({ outcome: "failed", reason: "the provider's signature does not verify against the key" });
  });

  it("refuses a key filed under another key's thumbprint", () => {
    const { bundle } = bundleWith();
    const [id] = Object.keys(bundle.keys);
    bundle.keys[id!]!.jwk = keyPair("ES256").jwk;
    expect(only(bundle)).toMatchObject({ outcome: "failed", reason: "the key filed under its thumbprint is a different key" });
  });

  it("refuses a key that is not from the token's issuer", () => {
    const { bundle } = bundleWith();
    Object.values(bundle.keys)[0]!.issuer = "https://gitlab.com";
    expect(only(bundle)).toMatchObject({ outcome: "failed", reason: `the token is from ${GITHUB}, and the key from https://gitlab.com` });
  });

  it("refuses a report that says another repository, ref or commit than the provider signed", () => {
    const identity = { trust: "verified", issuer: GITHUB, repository: "acme/web", ref: "refs/heads/main", sha: "4f2c1a9e" };
    expect(only(bundleWith({ identity: { ...identity, repository: "acme/other" } }).bundle).reason).toBe(
      "the report says acme/other, and GitHub Actions signed acme/web",
    );
    expect(only(bundleWith({ identity: { ...identity, ref: "refs/heads/release" } }).bundle).reason).toBe(
      "the report says refs/heads/release, and GitHub Actions signed refs/heads/main",
    );
    expect(only(bundleWith({ commit: "0000000" }).bundle).reason).toBe("the report says commit 0000000, and GitHub Actions signed 4f2c1a9e");
  });

  it("refuses a reading dated when its token was not valid", () => {
    const { bundle } = bundleWith({ recordedAt: "2026-11-04T09:14:30.000Z" });
    expect(only(bundle)).toMatchObject({ outcome: "failed" });
    expect(only(bundle).reason).toMatch(/^recorded at 2026-11-04T09:14:30.000Z, while the token was valid from 2026-11-03T09:14:00.000Z/);
  });

  it("says a build token signs the build and not the contents", () => {
    const gitlab = { iss: "https://gitlab.com", project_path: "acme/web", ref: "main", ref_type: "branch", sha: "4f2c1a9e", iat: IAT, exp: IAT + 300 };
    const { bundle } = bundleWith({
      kind: "build",
      claims: gitlab,
      identity: { trust: "verified", issuer: "https://gitlab.com", repository: "acme/web", ref: "refs/heads/main", sha: "4f2c1a9e" },
    });
    expect(only(bundle)).toMatchObject({ outcome: "build", provider: "GitLab CI", reason: "GitLab CI signed which build sent it, not what it contained" });
  });

  it("says when there is nothing to check but the control plane's word", () => {
    expect(only(bundleWith({ proof: null }).bundle)).toMatchObject({ outcome: "unsigned" });
  });

  it("refuses a token with no signature, or one only the holder of a shared secret could make", () => {
    const { bundle } = bundleWith();
    const [, payload] = bundle.readings[0]!.proof!.token.split(".");
    const header = (alg: string) => Buffer.from(JSON.stringify({ alg })).toString("base64url");
    for (const alg of ["none", "HS256"]) {
      bundle.readings[0]!.proof!.token = `${header(alg)}.${payload}.`;
      expect(only(bundle)).toMatchObject({ outcome: "failed", reason: `the token cannot be read: it is signed with ${alg}, which no CI provider uses` });
    }
  });

  it("does not let an EC key pass for an RSA signature", () => {
    const { privateKey } = keyPair("RS256");
    const { jwk } = keyPair("ES256");
    expect(signatureVerifies(decodeJwt(jwt("RS256", privateKey, GITHUB_CLAIMS)), jwk)).toBe(false);
  });
});

describe("the parts", () => {
  it("names a key as RFC 7638 does", () => {
    // The example in RFC 7638 section 3.1, and the thumbprint the RFC gives for it.
    const jwk = {
      kty: "RSA",
      n: "0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw",
      e: "AQAB",
      alg: "RS256",
      kid: "2011-04-29",
    };
    expect(thumbprint(jwk)).toBe("NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs");
  });

  it("reads each provider's claims as the control plane does", () => {
    expect(claimsOf({ repository: "acme/web", ref: "refs/heads/main", sha: "abc" })).toEqual({ provider: "github", repository: "acme/web", ref: "refs/heads/main", sha: "abc" });
    expect(claimsOf({ project_path: "acme/web", ref: "v1", ref_type: "tag", sha: "abc" })).toEqual({ provider: "gitlab", repository: "acme/web", ref: "refs/tags/v1", sha: "abc" });
    expect(claimsOf({ organization_slug: "acme", pipeline_slug: "web", build_branch: "main", build_commit: "abc" })).toEqual({
      provider: "buildkite",
      repository: "acme/web",
      ref: "refs/heads/main",
      sha: "abc",
    });
    expect(claimsOf({ "oidc.circleci.com/project-id": "p", "oidc.circleci.com/vcs-origin": "github.com/acme/web" })).toMatchObject({ provider: "circleci", repository: "github.com/acme/web" });
    expect(claimsOf({ "oidc.circleci.com/project-id": "p", "oidc.circleci.com/vcs-origin": "x", "oidc.circleci.com/ssh-rerun": true })).toHaveProperty("refused");
    expect(claimsOf({ sub: "nobody" })).toHaveProperty("refused");
  });
});

describe("nulladrift verify-evidence", () => {
  let dir: string;
  let out: string;
  let err: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "nulladrift-evidence-"));
    out = "";
    err = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => ((out += String(chunk)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => ((err += String(chunk)), true));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  async function file(bundle: unknown): Promise<string> {
    const path = join(dir, "bundle.json");
    await writeFile(path, JSON.stringify(bundle));
    return path;
  }

  it("passes a bundle whose proofs hold, and says what that rests on", async () => {
    expect(await runVerifyEvidence({ bundle: await file(bundleWith().bundle) })).toBe(EXIT_CLEAN);
    expect(out).toContain("GitHub Actions signed the build and these exact contents (acme/web)");
    expect(out).toContain("Acme (acme), 2026-10-01 to 2026-12-31");
    expect(out).toContain("1 reading behind the period's changes: 1 with contents signed, 0 with only the build signed, 0 unsigned, 0 failed.");
    expect(out).toContain(`compare it with what ${GITHUB} publishes`);
  });

  it("fails on a proof that does not hold", async () => {
    const { bundle } = bundleWith();
    bundle.readings[0]!.commit = "0000000";
    expect(await runVerifyEvidence({ bundle: await file(bundle) })).toBe(EXIT_DRIFT);
    expect(out).toContain("the report says commit 0000000");
  });

  it("passes an unsigned reading, and fails it with --strict", async () => {
    const path = await file(bundleWith({ proof: null }).bundle);
    expect(await runVerifyEvidence({ bundle: path })).toBe(EXIT_CLEAN);
    expect(await runVerifyEvidence({ bundle: path, strict: true })).toBe(EXIT_DRIFT);
  });

  it("says when the bundle holds fewer readings than the period had", async () => {
    const { bundle } = bundleWith();
    bundle.readingsTotal = 340;
    await runVerifyEvidence({ bundle: await file(bundle) });
    expect(out).toContain("This bundle holds 1 of 340 readings.");
  });

  it("writes JSON with --json", async () => {
    await runVerifyEvidence({ bundle: await file(bundleWith().bundle), json: true });
    const result = JSON.parse(out) as ReturnType<typeof verifyBundle>;
    expect(result.counts).toEqual({ contents: 1, build: 0, unsigned: 0, failed: 0 });
    expect(result.readings[0]).toMatchObject({ id: "r1", outcome: "contents" });
  });

  it("refuses a file that is not a bundle, with exit 2", async () => {
    expect(await runVerifyEvidence({ bundle: await file({ format: "something-else" }) })).toBe(EXIT_INCOMPLETE);
    expect(err).toContain("it is not an evidence bundle (format:");
    expect(await runVerifyEvidence({ bundle: undefined })).toBe(EXIT_INCOMPLETE);
  });

  it("prints a hostile bundle's text with its control characters made visible", async () => {
    const { bundle } = bundleWith({ proof: null });
    bundle.readings[0]!.project = "web\u001b[2J\u001b]0;owned\u0007";
    bundle.report.organization.name = "Acme\u001b[31m";
    await runVerifyEvidence({ bundle: await file(bundle) });
    expect(out).not.toContain("\u001b[2J");
    expect(out).not.toContain("\u0007");
    expect(out).not.toContain("Acme\u001b[31m");
  });
});
