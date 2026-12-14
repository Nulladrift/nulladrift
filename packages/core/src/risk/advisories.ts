/**
 * Known advisories for the one release a lock pins, as OSV.dev records them.
 *
 * Not a dependency scanner. The lock already holds the exact package and version behind each stdio
 * server, read from its registry, so the question asked here is the narrow one: does a published
 * advisory name this release? What it depends on is not asked about; `npm audit` and OSV's own
 * scanner cover that.
 *
 * Pure: this builds the queries and reads the answers, and the collector does the asking. The
 * control plane reads the same records the same way, so both reach the same severity, the same
 * fixed version and the same verdict for the same advisory.
 */
import { objectOr, objectsIn, stringOr } from "./untrusted";

/** The ratings, worst first. */
export const ADVISORY_SEVERITIES = ["critical", "high", "medium", "low"] as const;
/** `unrated` for a record that gives no rating this can read. */
export type AdvisorySeverity = (typeof ADVISORY_SEVERITIES)[number] | "unrated";

/**
 * `policy.advisories.failOn`: the lowest rating that fails `check`. `any` fails on every advisory,
 * rated or not; the four ratings never fail on an unrated one, since an unrated advisory may be
 * anything and the threshold names what it fails on.
 */
export const ADVISORY_FAIL_LEVELS = [...ADVISORY_SEVERITIES, "any"] as const;
export type AdvisoryFailLevel = (typeof ADVISORY_FAIL_LEVELS)[number];

/** One advisory the project has decided to accept, and why. `expires` is a date, `YYYY-MM-DD`, from which it stops applying. */
export interface AdvisoryIgnore {
  id: string;
  reason: string;
  expires?: string;
}

/** `policy.advisories` in mcp.lock. */
export interface AdvisoryPolicy {
  /** `false` turns the lookup off for everyone who checks this repository. */
  lookup?: boolean;
  failOn?: AdvisoryFailLevel;
  ignore?: AdvisoryIgnore[];
}

/** The release a server runs, as the lock pins it. Only npm and PyPI: the two registries OSV indexes that the lock records. */
export interface PinnedRelease {
  ecosystem: "npm" | "pypi";
  name: string;
  version: string;
}

/** An advisory as read from one OSV record, for one release. */
export interface Advisory {
  /** The record's id: `GHSA-…`, `PYSEC-…`, `MAL-…`. */
  id: string;
  /** Other ids for the same advisory, `CVE-…` among them, including those of records merged into this one. */
  aliases: string[];
  severity: AdvisorySeverity;
  summary?: string;
  /** The first release after the pinned one that the record says fixes it. Absent when none does. */
  fixed?: string;
  /** The record on osv.dev, which names its source. */
  url: string;
}

/** OSV's names for the two ecosystems. */
const OSV_ECOSYSTEM: Record<PinnedRelease["ecosystem"], string> = { npm: "npm", pypi: "PyPI" };

export const OSV_API = "https://api.osv.dev";
export const OSV_SITE = "https://osv.dev";

/**
 * An advisory id as OSV writes them: a prefix, a dash, and letters, digits and a few separators.
 * Anything else is not asked about and not printed, since it would be built into a URL and a link.
 */
const ADVISORY_ID = /^[A-Za-z][A-Za-z0-9]{0,19}-[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export function isAdvisoryId(id: unknown): id is string {
  return typeof id === "string" && ADVISORY_ID.test(id);
}

/** One query for `POST /v1/querybatch`: the package and the exact version, so OSV matches the version by the ecosystem's own rules. */
export function osvQuery(release: PinnedRelease): { package: { ecosystem: string; name: string }; version: string } {
  return { package: { ecosystem: OSV_ECOSYSTEM[release.ecosystem], name: release.name }, version: release.version };
}

export function advisoryUrl(id: string): string {
  return `${OSV_SITE}/vulnerability/${encodeURIComponent(id)}`;
}

/** Summaries are a line, not a document. Longer ones are cut here and marked. */
export const MAX_SUMMARY = 300;
const MAX_ALIASES = 20;

// ---------------------------------------------------------------------------------- severity

const LABELS: Record<string, AdvisorySeverity> = { critical: "critical", high: "high", moderate: "medium", medium: "medium", low: "low" };

/** GitHub's rating word, as GHSA records carry it in `database_specific.severity`. */
function labelled(value: unknown): AdvisorySeverity | undefined {
  const word = stringOr(value)?.trim().toLowerCase();
  return word !== undefined && Object.hasOwn(LABELS, word) ? LABELS[word] : undefined;
}

const CVSS3_WEIGHTS: Record<string, Record<string, number>> = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  UI: { N: 0.85, R: 0.62 },
  C: { H: 0.56, L: 0.22, N: 0 },
  I: { H: 0.56, L: 0.22, N: 0 },
  A: { H: 0.56, L: 0.22, N: 0 },
};

/** CVSS 3.1's Roundup: the smallest number with one decimal at or above the input, without floating-point surprises. */
function roundUp(value: number): number {
  const scaled = Math.round(value * 100_000);
  return scaled % 10_000 === 0 ? scaled / 100_000 : (Math.floor(scaled / 10_000) + 1) / 10;
}

/**
 * A CVSS 3.0 or 3.1 vector's base score, by the specification's formula, or nothing for a vector
 * that is not one. Version 4 needs the specification's lookup tables and is not scored here: a
 * record with only a 4.0 vector is rated by its label, or not at all.
 */
export function cvss3BaseScore(vector: string): number | undefined {
  const parts = vector.trim().split("/");
  if (!/^CVSS:3\.[01]$/.test(parts[0] ?? "")) return undefined;
  const metrics = new Map<string, string>();
  for (const part of parts.slice(1)) {
    const [key, value] = part.split(":");
    if (key === undefined || value === undefined || metrics.has(key)) return undefined;
    metrics.set(key, value);
  }
  const scope = metrics.get("S");
  if (scope !== "U" && scope !== "C") return undefined;
  const changed = scope === "C";
  const weight = (key: string): number | undefined => {
    const value = metrics.get(key);
    return value === undefined ? undefined : CVSS3_WEIGHTS[key]?.[value];
  };
  const privileges = metrics.get("PR");
  const pr = privileges === "N" ? 0.85 : privileges === "L" ? (changed ? 0.68 : 0.62) : privileges === "H" ? (changed ? 0.5 : 0.27) : undefined;
  const [av, ac, ui, c, i, a] = ["AV", "AC", "UI", "C", "I", "A"].map(weight);
  if (av === undefined || ac === undefined || ui === undefined || c === undefined || i === undefined || a === undefined || pr === undefined) return undefined;

  const iss = 1 - (1 - c) * (1 - i) * (1 - a);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  if (impact <= 0) return 0;
  const exploitability = 8.22 * av * ac * pr * ui;
  return roundUp(Math.min((changed ? 1.08 : 1) * (impact + exploitability), 10));
}

/** CVSS's own bands. A score of 0 is no rating at all. */
function rated(score: number): AdvisorySeverity | undefined {
  if (score >= 9) return "critical";
  if (score >= 7) return "high";
  if (score >= 4) return "medium";
  if (score > 0) return "low";
  return undefined;
}

/**
 * How severe a record says it is, in this order:
 *
 * 1. The database's own word: GitHub's `database_specific.severity` (`CRITICAL`, `HIGH`,
 *    `MODERATE`, `LOW`), or the same word on the affected package.
 * 2. A CVSS 3.x vector, scored by its formula.
 * 3. A record of malicious code (an id starting `MAL-`), which carries no rating, is critical:
 *    the release is the attack.
 *
 * Otherwise `unrated`. The rating is never guessed from the summary.
 */
export function osvSeverity(record: unknown): AdvisorySeverity {
  const entry = objectOr(record);
  const own = labelled(objectOr(entry["database_specific"])["severity"]);
  if (own) return own;
  for (const affected of objectsIn(entry["affected"])) {
    const word = labelled(objectOr(affected["database_specific"])["severity"]) ?? labelled(objectOr(affected["ecosystem_specific"])["severity"]);
    if (word) return word;
  }
  const scores = [...objectsIn(entry["severity"]), ...objectsIn(entry["affected"]).flatMap((affected) => objectsIn(affected["severity"]))]
    .filter((score) => score["type"] === "CVSS_V3")
    .map((score) => cvss3BaseScore(stringOr(score["score"]) ?? ""))
    .filter((score): score is number => score !== undefined);
  if (scores.length > 0) {
    const worst = rated(Math.max(...scores));
    if (worst) return worst;
  }
  if (stringOr(entry["id"])?.startsWith("MAL-") === true) return "critical";
  return "unrated";
}

const RANK: Record<AdvisorySeverity, number> = { critical: 4, high: 3, medium: 2, low: 1, unrated: 0 };

export function severityRank(severity: AdvisorySeverity): number {
  return RANK[severity];
}

// ---------------------------------------------------------------------------------- versions

/** npm's: `1.2.3`, `1.2.3-rc.1`. Build metadata is ignored, as semver says. */
function npmKey(version: string): { core: number[]; pre: string[] } | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version.trim());
  if (!match) return undefined;
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] === undefined ? [] : match[4].split(".") };
}

function compareNpm(a: string, b: string): number | undefined {
  const left = npmKey(a);
  const right = npmKey(b);
  if (!left || !right) return undefined;
  for (let index = 0; index < 3; index += 1) {
    const difference = left.core[index]! - right.core[index]!;
    if (difference !== 0) return Math.sign(difference);
  }
  // A release sorts after its own pre-releases.
  if (left.pre.length === 0 || right.pre.length === 0) return Math.sign(right.pre.length - left.pre.length);
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    const x = left.pre[index];
    const y = right.pre[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn && Number(x) !== Number(y)) return Math.sign(Number(x) - Number(y));
    if (xn !== yn) return xn ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** PEP 440's pattern, as `packaging` writes it. A local label (`+cpu`) is read and ignored. */
const PEP440 =
  /^\s*v?(?:(?:(?<epoch>\d+)!)?(?<release>\d+(?:\.\d+)*)(?:[-_.]?(?<preL>alpha|a|beta|b|preview|pre|c|rc)[-_.]?(?<preN>\d+)?)?(?:-(?<postN1>\d+)|[-_.]?(?<postL>post|rev|r)[-_.]?(?<postN2>\d+)?)?(?:[-_.]?(?<devL>dev)[-_.]?(?<devN>\d+)?)?)(?:\+[a-z0-9]+(?:[-_.][a-z0-9]+)*)?\s*$/i;

const PRE_ORDER: Record<string, number> = { a: 0, alpha: 0, b: 1, beta: 1, c: 2, rc: 2, pre: 2, preview: 2 };

/**
 * A sort key for a PyPI version, following `packaging`'s: the epoch, the release with trailing
 * zeros dropped, then a pre-release before its release, a post-release after it, and a
 * development release before whatever it is a development release of.
 */
function pypiKey(version: string): { release: number[]; tail: number[] } | undefined {
  const groups = PEP440.exec(version)?.groups;
  if (!groups) return undefined;
  const release = groups["release"]!.split(".").map(Number);
  while (release.length > 1 && release.at(-1) === 0) release.pop();
  const postNumber = groups["postN1"] ?? groups["postN2"];
  const post = postNumber !== undefined ? Number(postNumber) : groups["postL"] !== undefined ? 0 : undefined;
  const dev = groups["devL"] !== undefined ? Number(groups["devN"] ?? 0) : undefined;
  const preLabel = groups["preL"]?.toLowerCase();
  // `1.0.dev1` sorts before `1.0a1`, which sorts before `1.0`: [0], then [1, kind, n], then [2].
  const pre = preLabel !== undefined ? [1, PRE_ORDER[preLabel] ?? 2, Number(groups["preN"] ?? 0)] : dev !== undefined && post === undefined ? [0, 0, 0] : [2, 0, 0];
  return { release: [Number(groups["epoch"] ?? 0), ...release], tail: [...pre, post ?? -1, dev ?? Number.MAX_SAFE_INTEGER] };
}

function compareNumbers(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** Negative, zero or positive as `a` sorts before, with or after `b` in its ecosystem; nothing when either cannot be read. */
export function compareVersions(ecosystem: PinnedRelease["ecosystem"], a: string, b: string): number | undefined {
  if (ecosystem === "npm") return compareNpm(a, b);
  const left = pypiKey(a);
  const right = pypiKey(b);
  if (!left || !right) return undefined;
  return compareNumbers(left.release, right.release) || compareNumbers(left.tail, right.tail);
}

// ---------------------------------------------------------------------------------- records

/** PEP 503's form of a PyPI name, as the lock records it and OSV compares it. */
function normalizedName(ecosystem: PinnedRelease["ecosystem"], name: string): string {
  return ecosystem === "pypi" ? name.replace(/[-_.]+/g, "-").toLowerCase() : name;
}

/** The record's entries for this release's package; a record can name several packages. */
function affectedEntries(record: Record<string, unknown>, release: PinnedRelease): Array<Record<string, unknown>> {
  const wanted = normalizedName(release.ecosystem, release.name);
  return objectsIn(record["affected"]).filter((affected) => {
    const pkg = objectOr(affected["package"]);
    const ecosystem = stringOr(pkg["ecosystem"]);
    const name = stringOr(pkg["name"]);
    return ecosystem?.toLowerCase() === OSV_ECOSYSTEM[release.ecosystem].toLowerCase() && name !== undefined && normalizedName(release.ecosystem, name) === wanted;
  });
}

/**
 * The release to move to: the lowest `fixed` event in the record's ranges for this package that
 * sorts after the pinned version. A record can fix one line of releases and not another (fixed in
 * 1.4.2 and in 2.0.1), and only a release after the pinned one is a way out. When the versions
 * cannot be compared, a fix is named only if the record names exactly one.
 */
export function fixedAfter(record: unknown, release: PinnedRelease): string | undefined {
  const fixes = new Set<string>();
  for (const affected of affectedEntries(objectOr(record), release)) {
    for (const range of objectsIn(affected["ranges"])) {
      if (range["type"] !== "SEMVER" && range["type"] !== "ECOSYSTEM") continue;
      for (const event of objectsIn(range["events"])) {
        const fixed = stringOr(event["fixed"]);
        if (fixed !== undefined && fixed.length > 0 && fixed.length <= 100) fixes.add(fixed);
      }
    }
  }
  const candidates = [...fixes];
  const comparable = candidates.every((fixed) => compareVersions(release.ecosystem, fixed, release.version) !== undefined);
  if (!comparable) return candidates.length === 1 ? candidates[0] : undefined;
  return candidates
    .filter((fixed) => compareVersions(release.ecosystem, fixed, release.version)! > 0)
    .sort((a, b) => compareVersions(release.ecosystem, a, b)!)[0];
}

/** A record's summary, or the first line of its details when it has none, cut to `MAX_SUMMARY`. */
function summaryOf(record: Record<string, unknown>): string | undefined {
  const text = stringOr(record["summary"])?.trim() || stringOr(record["details"])?.trim().split(/\r?\n/)[0]?.trim();
  if (!text) return undefined;
  const flat = text.replace(/\s+/g, " ");
  return flat.length > MAX_SUMMARY ? `${flat.slice(0, MAX_SUMMARY - 1)}…` : flat;
}

/**
 * One OSV record, as an advisory for this release, or nothing when it is not a record: no usable
 * id, or withdrawn. Everything in it is a third party's text, read as untrusted.
 */
export function readOsvRecord(record: unknown, release: PinnedRelease): Advisory | undefined {
  const entry = objectOr(record);
  const id = entry["id"];
  if (!isAdvisoryId(id)) return undefined;
  // A withdrawn advisory is one its database took back.
  if (stringOr(entry["withdrawn"]) !== undefined) return undefined;
  const aliases = [...new Set((Array.isArray(entry["aliases"]) ? entry["aliases"] : []).filter(isAdvisoryId))].filter((alias) => alias !== id).slice(0, MAX_ALIASES);
  const summary = summaryOf(entry);
  const fixed = fixedAfter(entry, release);
  return {
    id,
    aliases,
    severity: osvSeverity(entry),
    ...(summary === undefined ? {} : { summary }),
    ...(fixed === undefined ? {} : { fixed }),
    url: advisoryUrl(id),
  };
}

/** Which of two records for one advisory to show: one with a rating, then GitHub's, then the Python database's, then by id. */
function preferred(a: Advisory, b: Advisory): Advisory {
  if ((a.severity === "unrated") !== (b.severity === "unrated")) return a.severity === "unrated" ? b : a;
  const order = (id: string) => (id.startsWith("GHSA-") ? 0 : id.startsWith("PYSEC-") ? 1 : id.startsWith("MAL-") ? 2 : 3);
  if (order(a.id) !== order(b.id)) return order(a.id) < order(b.id) ? a : b;
  return a.id <= b.id ? a : b;
}

/**
 * One advisory per issue. OSV holds a record from each database that published one, so a PyPI
 * release can come back with `GHSA-…` and `PYSEC-…` for the same flaw, each naming the other as an
 * alias. Records joined by an id or an alias are merged: the preferred one's id, the worst rating
 * either gives, and every other id as an alias.
 */
export function mergeAdvisories(found: readonly Advisory[]): Advisory[] {
  const groups: Advisory[][] = [];
  for (const advisory of found) {
    const ids = new Set([advisory.id, ...advisory.aliases]);
    const joined = groups.filter((group) => group.some((member) => ids.has(member.id) || member.aliases.some((alias) => ids.has(alias))));
    const merged = [...joined.flat(), advisory];
    for (const group of joined) groups.splice(groups.indexOf(group), 1);
    groups.push(merged);
  }
  return groups
    .map((group) => {
      const lead = group.reduce(preferred);
      const worst = group.reduce((a, b) => (RANK[b.severity] > RANK[a.severity] ? b : a)).severity;
      const aliases = [...new Set(group.flatMap((member) => [member.id, ...member.aliases]))].filter((id) => id !== lead.id).sort().slice(0, MAX_ALIASES);
      const fixed = lead.fixed ?? group.find((member) => member.fixed !== undefined)?.fixed;
      const summary = lead.summary ?? group.find((member) => member.summary !== undefined)?.summary;
      return { ...lead, aliases, severity: worst, ...(summary === undefined ? {} : { summary }), ...(fixed === undefined ? {} : { fixed }) };
    })
    .sort((a, b) => RANK[b.severity] - RANK[a.severity] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// ---------------------------------------------------------------------------------- policy

/** An advisory with what the lock's policy makes of it. */
export interface JudgedAdvisory extends Advisory {
  /** Under `policy.advisories.ignore`, with the reason given there. Never fails. */
  ignored?: { reason: string; expires?: string };
  /** An ignore that named it and has expired, by its date. The advisory is judged as though it were not there. */
  ignoreExpired?: string;
  /** At or above `policy.advisories.failOn`, and not ignored: `check` fails on it. */
  fails?: true;
}

/** `YYYY-MM-DD`, a real date. */
export function isIgnoreDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toISOString().slice(0, 10) === value;
}

/** Whether `failOn` fails this rating. */
export function meetsFailLevel(severity: AdvisorySeverity, failOn: AdvisoryFailLevel | undefined): boolean {
  if (failOn === undefined) return false;
  if (failOn === "any") return true;
  return severity !== "unrated" && RANK[severity] >= RANK[failOn];
}

/**
 * What the policy makes of each advisory. An ignore matches by the advisory's id or any of its
 * aliases, so ignoring a CVE ignores the GitHub advisory that carries it. One whose `expires` date
 * has come (UTC) no longer applies, and says so. Without `failOn`, nothing fails.
 */
export function judgeAdvisories(found: readonly Advisory[], policy: AdvisoryPolicy | undefined, now: Date = new Date()): JudgedAdvisory[] {
  const today = now.toISOString().slice(0, 10);
  return found.map((advisory) => {
    const ids = new Set([advisory.id, ...advisory.aliases].map((id) => id.toUpperCase()));
    const ignores = (policy?.ignore ?? []).filter((entry) => ids.has(entry.id.trim().toUpperCase()));
    const live = ignores.find((entry) => entry.expires === undefined || entry.expires > today);
    if (live) return { ...advisory, ignored: { reason: live.reason, ...(live.expires === undefined ? {} : { expires: live.expires }) } };
    const lapsed = ignores.map((entry) => entry.expires).filter((date): date is string => date !== undefined).sort().at(-1);
    return {
      ...advisory,
      ...(lapsed === undefined ? {} : { ignoreExpired: lapsed }),
      ...(meetsFailLevel(advisory.severity, policy?.failOn) ? { fails: true as const } : {}),
    };
  });
}
