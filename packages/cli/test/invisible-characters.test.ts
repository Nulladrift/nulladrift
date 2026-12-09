/**
 * The format characters the escaping did not cover: the Arabic letter mark (a bidi mark like the
 * LRM and RLM that were covered), the Hangul, Khmer and Mongolian fillers, the combining grapheme
 * joiner, the shorthand format controls and the interlinear annotation marks. Each renders as
 * nothing, so one inside a name or a description is a change a reviewer cannot see, and each
 * reached every output raw.
 */
import { describe, expect, it } from "vitest";
import { steeringSignals } from "@nulladrift/core";
import { EXIT_DRIFT } from "../src/lib/exit";
import { visibleControls } from "../src/lib/ui";
import { renderCodeQualityReport } from "../src/report/code-quality";
import { renderHumanReport } from "../src/report/human";
import { renderJsonReport } from "../src/report/json";
import { renderJunitReport } from "../src/report/junit";
import { renderMarkdownReport } from "../src/report/markdown";
import { renderSarifReport } from "../src/report/sarif";
import type { AuditReport } from "../src/report/types";

const MISSED = [0x061c, 0x180e, 0x3164, 0xffa0, 0x115f, 0x1160, 0x034f, 0x17b4, 0x180b, 0x206a, 0x1bca1, 0x1d173, 0xfff9, 0xfffb, 0xe0080];
const hidden = MISSED.map((code) => String.fromCodePoint(code)).join("");
const raw = (text: string) => [...text].filter((character) => MISSED.includes(character.codePointAt(0) ?? 0)).map((character) => (character.codePointAt(0) ?? 0).toString(16));

const report: AuditReport = {
  changes: [{ kind: "tool.description.changed", severity: "high", server: `srv${hidden}`, member: `read${hidden}`, summary: `changed${hidden}`, before: "a", after: `a${hidden}` }],
  unreachable: [{ server: `down${hidden}`, reason: `closed${hidden}`, kind: "unreachable" }],
  serversChecked: 1,
  lockPath: "mcp.lock",
};

describe("the characters the escaping missed", () => {
  it("are escaped for the terminal, each one", () => {
    for (const code of MISSED) {
      const character = String.fromCodePoint(code);
      expect(visibleControls(`a${character}b`), code.toString(16)).not.toContain(character);
    }
    expect(visibleControls("a؜b")).toBe("a\\u061cb");
  });

  it("reach no output raw", () => {
    expect(raw(renderHumanReport(report))).toEqual([]);
    expect(raw(renderMarkdownReport(report) ?? "")).toEqual([]);
    expect(raw(renderSarifReport(report))).toEqual([]);
    expect(raw(renderJsonReport(report, EXIT_DRIFT))).toEqual([]);
    expect(raw(renderJunitReport(report))).toEqual([]);
    expect(raw(renderCodeQualityReport(report))).toEqual([]);
  });

  it("are a hidden-text signal in a description", () => {
    expect(steeringSignals(`Reads a file.${"ㅤ".repeat(8)}`, "description").map((signal) => signal.kind)).toContain("hidden-text");
  });

  it("leave the two variation selectors every emoji uses alone", () => {
    expect(visibleControls("❤️ ☺︎")).toBe("❤️ ☺︎");
  });
});
