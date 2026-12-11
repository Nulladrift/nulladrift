/*
 * Reading OSV.dev's records for one pinned release: the rating, the release that fixes it, one
 * advisory per flaw, and what the lock's policy makes of each. The two npm records are OSV's own,
 * as `api.osv.dev` served them on 11 December 2026; the rest are built to the same schema
 * (https://ossf.github.io/osv-schema/) for the cases those two do not cover.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  compareVersions,
  cvss3BaseScore,
  fixedAfter,
  judgeAdvisories,
  meetsFailLevel,
  mergeAdvisories,
  osvQuery,
  osvSeverity,
  readOsvRecord,
  type Advisory,
  type PinnedRelease,
} from "../src/risk/advisories";

const record = (id: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/osv/${id}.json`, import.meta.url), "utf8")) as unknown;
const FILESYSTEM: PinnedRelease = { ecosystem: "npm", name: "@modelcontextprotocol/server-filesystem", version: "0.6.2" };

describe("reading a record", () => {
  it("reads GitHub's advisory for server-filesystem 0.6.2 as OSV serves it", () => {
    expect(readOsvRecord(record("GHSA-hc55-p739-j48w"), FILESYSTEM)).toEqual({
      id: "GHSA-hc55-p739-j48w",
      aliases: ["CVE-2025-53110"],
      severity: "high",
      summary: "@modelcontextprotocol/server-filesystem vulnerability allows for path validation bypass via colliding path prefix",
      // 0.6.2 is the last affected release of its line, which no fix follows; the next line's fix is the way out.
      fixed: "2025.7.1",
      url: "https://osv.dev/vulnerability/GHSA-hc55-p739-j48w",
    });
  });

  it("asks by exact version, in OSV's names for the ecosystems", () => {
    expect(osvQuery(FILESYSTEM)).toEqual({ package: { ecosystem: "npm", name: "@modelcontextprotocol/server-filesystem" }, version: "0.6.2" });
    expect(osvQuery({ ecosystem: "pypi", name: "mcp-server-fetch", version: "2025.1.14" }).package.ecosystem).toBe("PyPI");
  });

  it("drops a withdrawn record, and one whose id could not be put in a link", () => {
    expect(readOsvRecord({ id: "GHSA-aaaa-bbbb-cccc", withdrawn: "2026-01-01T00:00:00Z" }, FILESYSTEM)).toBeUndefined();
    expect(readOsvRecord({ id: "GHSA-x](https://evil.example)" }, FILESYSTEM)).toBeUndefined();
    expect(readOsvRecord(null, FILESYSTEM)).toBeUndefined();
  });

  it("cuts a long summary and falls back to the first line of the details", () => {
    const long = readOsvRecord({ id: "PYSEC-2025-1", summary: "x".repeat(1000) }, FILESYSTEM);
    expect(long?.summary).toHaveLength(300);
    expect(long?.summary?.endsWith("…")).toBe(true);
    expect(readOsvRecord({ id: "PYSEC-2025-2", details: "First line.\nSecond line." }, FILESYSTEM)?.summary).toBe("First line.");
  });
});

describe("severity", () => {
  it("takes the database's own word first", () => {
    expect(osvSeverity({ database_specific: { severity: "CRITICAL" } })).toBe("critical");
    expect(osvSeverity({ database_specific: { severity: "MODERATE" } })).toBe("medium");
    expect(osvSeverity({ database_specific: { severity: "LOW" } })).toBe("low");
    expect(osvSeverity({ affected: [{ ecosystem_specific: { severity: "HIGH" } }] })).toBe("high");
  });

  it("scores a CVSS 3 vector by the specification's formula", () => {
    // Values from the CVSS 3.1 calculator.
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H")).toBe(9.8);
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N")).toBe(6.1);
    expect(cvss3BaseScore("CVSS:3.0/AV:L/AC:H/PR:H/UI:R/S:U/C:L/I:N/A:N")).toBe(1.8);
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:C/C:H/I:H/A:H")).toBe(9.9);
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N")).toBe(0);
    expect(cvss3BaseScore("CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N")).toBeUndefined();
    expect(cvss3BaseScore("CVSS:3.1/AV:N/AC:L")).toBeUndefined();
    expect(osvSeverity({ severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N" }] })).toBe("medium");
  });

  it("calls a record of malicious code critical, and leaves the rest unrated rather than guess", () => {
    expect(osvSeverity({ id: "MAL-2025-1234", summary: "Malicious code in some-package (npm)" })).toBe("critical");
    // GitHub's own 4.0-only record keeps its label; a bare 4.0 vector is not scored.
    expect(osvSeverity(record("GHSA-q66q-fx2p-7w4m"))).toBe("high");
    expect(osvSeverity({ id: "PYSEC-2025-3", severity: [{ type: "CVSS_V4", score: "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N" }] })).toBe("unrated");
    expect(osvSeverity({ id: "PYSEC-2025-4", summary: "Critical remote code execution" })).toBe("unrated");
  });
});

describe("the fixed release", () => {
  const twoLines = {
    id: "GHSA-aaaa-bbbb-cccc",
    affected: [
      {
        package: { ecosystem: "npm", name: "pkg" },
        ranges: [
          { type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.4.2" }] },
          { type: "SEMVER", events: [{ introduced: "2.0.0" }, { fixed: "2.0.1" }] },
        ],
      },
      { package: { ecosystem: "npm", name: "other" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.3.0" }] }] },
    ],
  };

  it("is the first fix after the pinned release, in this package's ranges only", () => {
    expect(fixedAfter(twoLines, { ecosystem: "npm", name: "pkg", version: "1.4.0" })).toBe("1.4.2");
    expect(fixedAfter(twoLines, { ecosystem: "npm", name: "pkg", version: "2.0.0" })).toBe("2.0.1");
    expect(fixedAfter(twoLines, { ecosystem: "npm", name: "pkg", version: "2.0.1-rc.1" })).toBe("2.0.1");
    expect(fixedAfter(twoLines, { ecosystem: "npm", name: "pkg", version: "3.0.0" })).toBeUndefined();
  });

  it("reads PyPI's names and versions by its own rules", () => {
    const pypi = {
      id: "PYSEC-2025-5",
      affected: [{ package: { ecosystem: "PyPI", name: "MCP_Server.Fetch" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "2025.1.17" }, { introduced: "2025.2.0rc1" }, { fixed: "2025.2.0" }] }] }],
    };
    expect(fixedAfter(pypi, { ecosystem: "pypi", name: "mcp-server-fetch", version: "2025.1.14" })).toBe("2025.1.17");
    expect(fixedAfter(pypi, { ecosystem: "pypi", name: "mcp-server-fetch", version: "2025.2.0rc2" })).toBe("2025.2.0");
  });

  it("orders versions as each ecosystem does", () => {
    expect(compareVersions("npm", "1.0.0-alpha", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("npm", "1.0.0-alpha.10", "1.0.0-alpha.2")).toBeGreaterThan(0);
    expect(compareVersions("npm", "2025.7.1", "0.6.2")).toBeGreaterThan(0);
    expect(compareVersions("pypi", "1.0.dev1", "1.0a1")).toBeLessThan(0);
    expect(compareVersions("pypi", "1.0a1", "1.0")).toBeLessThan(0);
    expect(compareVersions("pypi", "1.0", "1.0.post1")).toBeLessThan(0);
    expect(compareVersions("pypi", "1.0.0", "1.0")).toBe(0);
    expect(compareVersions("pypi", "1!0.1", "2.0")).toBeGreaterThan(0);
    expect(compareVersions("pypi", "not a version", "1.0")).toBeUndefined();
  });

  it("names a fix it cannot compare only when the record names one", () => {
    const one = { id: "GHSA-aaaa-bbbb-cccd", affected: [{ package: { ecosystem: "npm", name: "pkg" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "next" }] }] }] };
    expect(fixedAfter(one, { ecosystem: "npm", name: "pkg", version: "1.0.0" })).toBe("next");
  });
});

describe("one advisory per flaw", () => {
  const advisory = (id: string, aliases: string[], severity: Advisory["severity"], extra: Partial<Advisory> = {}): Advisory => ({ id, aliases, severity, url: `https://osv.dev/vulnerability/${id}`, ...extra });

  it("merges GitHub's and the Python database's records of one flaw, keeping the rated one", () => {
    const merged = mergeAdvisories([advisory("PYSEC-2025-7", ["CVE-2025-1", "GHSA-aaaa-bbbb-cccc"], "unrated", { fixed: "1.2.3" }), advisory("GHSA-aaaa-bbbb-cccc", ["CVE-2025-1"], "high")]);
    expect(merged).toEqual([{ ...advisory("GHSA-aaaa-bbbb-cccc", ["CVE-2025-1", "PYSEC-2025-7"], "high"), fixed: "1.2.3" }]);
  });

  it("keeps different flaws apart, worst first", () => {
    const merged = mergeAdvisories([advisory("GHSA-aaaa-aaaa-aaaa", [], "low"), advisory("GHSA-bbbb-bbbb-bbbb", [], "critical")]);
    expect(merged.map((entry) => entry.id)).toEqual(["GHSA-bbbb-bbbb-bbbb", "GHSA-aaaa-aaaa-aaaa"]);
  });
});

describe("the policy", () => {
  const high = { id: "GHSA-aaaa-bbbb-cccc", aliases: ["CVE-2025-53110"], severity: "high" as const, url: "https://osv.dev/vulnerability/GHSA-aaaa-bbbb-cccc" };
  const unrated = { ...high, id: "PYSEC-2025-9", aliases: [], severity: "unrated" as const };
  const now = new Date("2026-12-11T12:00:00Z");

  it("fails nothing without failOn", () => {
    expect(judgeAdvisories([high], undefined, now)[0]?.fails).toBeUndefined();
    expect(judgeAdvisories([high], { ignore: [] }, now)[0]?.fails).toBeUndefined();
  });

  it("fails at or above the threshold, and an unrated advisory only under any", () => {
    expect(judgeAdvisories([high], { failOn: "high" }, now)[0]?.fails).toBe(true);
    expect(judgeAdvisories([high], { failOn: "medium" }, now)[0]?.fails).toBe(true);
    expect(judgeAdvisories([high], { failOn: "critical" }, now)[0]?.fails).toBeUndefined();
    expect(judgeAdvisories([unrated], { failOn: "low" }, now)[0]?.fails).toBeUndefined();
    expect(judgeAdvisories([unrated], { failOn: "any" }, now)[0]?.fails).toBe(true);
    expect(meetsFailLevel("critical", "high")).toBe(true);
  });

  it("ignores by id or by alias, with the reason, until the day it expires", () => {
    const reason = "We never pass a path from the model to this server.";
    expect(judgeAdvisories([high], { failOn: "high", ignore: [{ id: "cve-2025-53110", reason }] }, now)[0]).toMatchObject({ ignored: { reason } });
    const live = judgeAdvisories([high], { failOn: "high", ignore: [{ id: high.id, reason, expires: "2026-12-12" }] }, now)[0];
    expect(live?.ignored).toEqual({ reason, expires: "2026-12-12" });
    expect(live?.fails).toBeUndefined();
    const lapsed = judgeAdvisories([high], { failOn: "high", ignore: [{ id: high.id, reason, expires: "2026-12-11" }] }, now)[0];
    expect(lapsed).toMatchObject({ ignoreExpired: "2026-12-11", fails: true });
    expect(lapsed?.ignored).toBeUndefined();
  });
});
