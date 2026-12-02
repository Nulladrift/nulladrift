/**
 * Just enough JWS to check a CI provider's token against a key somebody handed you.
 *
 * `verify-evidence` runs on an auditor's machine, often offline, against a file from the party
 * being audited. So it takes no dependency it does not need, fetches nothing, and accepts only the
 * asymmetric algorithms CI providers sign with: with a public key in hand, `HS256` is the classic
 * confusion attack, and `none` is no signature at all.
 */
import { constants, createHash, createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";

/** The control plane's list (server/src/ingest/build-identity.ts), and the hash each signs over. */
const ALGORITHMS = {
  RS256: { family: "RSA", hash: "sha256" },
  RS384: { family: "RSA", hash: "sha384" },
  RS512: { family: "RSA", hash: "sha512" },
  PS256: { family: "RSA-PSS", hash: "sha256" },
  ES256: { family: "EC", hash: "sha256" },
  ES384: { family: "EC", hash: "sha384" },
} as const;

type Algorithm = keyof typeof ALGORITHMS;

export interface DecodedJwt {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  algorithm: Algorithm;
  signingInput: Buffer;
  signature: Buffer;
}

const BASE64URL = /^[A-Za-z0-9_-]*$/;

function part(segment: string, what: string): Buffer {
  if (!BASE64URL.test(segment)) throw new Error(`its ${what} is not base64url`);
  return Buffer.from(segment, "base64url");
}

function object(bytes: Buffer, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`its ${what} is not JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`its ${what} is not a JSON object`);
  return value as Record<string, unknown>;
}

/** The token's parts, read but not yet trusted. Throws, saying why, on anything that is not a signed JWT. */
export function decodeJwt(token: string): DecodedJwt {
  const segments = token.split(".");
  if (segments.length !== 3) throw new Error("it is not a JWT");
  const [head, body, signature] = segments as [string, string, string];
  const header = object(part(head, "header"), "header");
  const payload = object(part(body, "payload"), "payload");
  const algorithm = header["alg"];
  if (typeof algorithm !== "string" || !Object.hasOwn(ALGORITHMS, algorithm)) {
    throw new Error(`it is signed with ${typeof algorithm === "string" ? algorithm : "no algorithm"}, which no CI provider uses`);
  }
  return { header, payload, algorithm: algorithm as Algorithm, signingInput: Buffer.from(`${head}.${body}`), signature: part(signature, "signature") };
}

function publicKey(jwk: Record<string, unknown>): KeyObject {
  // Only the public members: a JWK carrying `d` would otherwise import as a private key.
  const members = ["kty", "n", "e", "crv", "x", "y"].filter((member) => typeof jwk[member] === "string");
  return createPublicKey({ key: Object.fromEntries(members.map((member) => [member, jwk[member]])) as JsonWebKey, format: "jwk" });
}

/** Whether `key` signed this token. False, never a throw, for a key of the wrong kind. */
export function signatureVerifies(jwt: DecodedJwt, jwk: Record<string, unknown>): boolean {
  const { family, hash } = ALGORITHMS[jwt.algorithm];
  let key: KeyObject;
  try {
    key = publicKey(jwk);
  } catch {
    return false;
  }
  const type = key.asymmetricKeyType;
  try {
    if (family === "EC") return type === "ec" && verify(hash, jwt.signingInput, { key, dsaEncoding: "ieee-p1363" }, jwt.signature);
    if (family === "RSA-PSS") {
      return type === "rsa" && verify(hash, jwt.signingInput, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, jwt.signature);
    }
    return type === "rsa" && verify(hash, jwt.signingInput, key, jwt.signature);
  } catch {
    return false;
  }
}

/** RFC 7638: the key's required members, in lexicographic order, hashed. What the bundle names each key by. */
export function thumbprint(jwk: Record<string, unknown>): string | undefined {
  const required: Record<string, readonly string[]> = { RSA: ["e", "kty", "n"], EC: ["crv", "kty", "x", "y"], OKP: ["crv", "kty", "x"] };
  const members = typeof jwk["kty"] === "string" ? required[jwk["kty"]] : undefined;
  if (!members || members.some((member) => typeof jwk[member] !== "string")) return undefined;
  const canonical = JSON.stringify(Object.fromEntries(members.map((member) => [member, jwk[member]])));
  return createHash("sha256").update(canonical).digest("base64url");
}
