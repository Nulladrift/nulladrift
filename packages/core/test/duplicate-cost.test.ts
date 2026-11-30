/**
 * Copies of one member, thousands of them, cost what they weigh.
 *
 * The control plane runs this engine on the thread every tenant's requests share. A reading of
 * about 20 KB that declared one tool 1,500 times produced a 206 MB change list and a gigabyte of
 * memory: every extra copy carried both whole lists. 5,000 identical copies on both sides, with
 * nothing but the instructions changed, held the thread for six seconds classifying the same
 * tool 25 million times. Found in a security review.
 *
 * What is said has to stay proportional to what was sent, and every different copy still has to
 * be said: dropping one would be a false clean.
 */
import { describe, expect, it } from "vitest";
import { diffLockfiles } from "../src/diff/index";
import type { Change } from "../src/diff/types";
import type { LockedTool } from "../src/lock/types";
import { lock, server, tool } from "./builders";

const COPIES = 3_000;
const READ_FILE = tool("read_file", { description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } });

const withTools = (tools: LockedTool[], fields: { instructions?: string } = {}) => lock({ fs: server({ tools, ...fields }) });
const copies = (member: LockedTool, count = COPIES) => Array.from({ length: count }, () => member);
const bytes = (value: unknown) => JSON.stringify(value).length;

function timed(run: () => Change[]): { changes: Change[]; ms: number; size: number } {
  const started = performance.now();
  const changes = run();
  // Serialized inside the clock: storing and returning the list is where the memory went.
  const size = bytes(changes);
  return { changes, ms: performance.now() - started, size };
}

describe("one approved tool, declared thousands of times", () => {
  it("is one finding of bounded size, not one per copy carrying every copy", () => {
    const before = withTools([READ_FILE]);
    const after = withTools(copies(READ_FILE));
    const { changes, ms, size } = timed(() => diffLockfiles(before, after));

    expect(changes.map((change) => change.kind)).toEqual(["tool.changed"]);
    expect(changes[0]?.summary).toContain(`declared ${COPIES} times`);
    // Each different definition once on either side, whatever the count.
    expect(changes[0]?.before).toEqual([READ_FILE]);
    expect(changes[0]?.after).toEqual([READ_FILE]);
    expect(size).toBeLessThan(4 * 1024);
    expect(ms).toBeLessThan(2_000);
  });

  it("costs little to compare against itself when only the instructions moved", () => {
    const before = withTools(copies(READ_FILE, 5_000), { instructions: "one" });
    const after = withTools(copies(READ_FILE, 5_000), { instructions: "two" });
    const { changes, ms } = timed(() => diffLockfiles(before, after));

    expect(changes.map((change) => change.kind)).toEqual(["server.instructions.changed"]);
    expect(ms).toBeLessThan(1_000);
  });
});

describe("thousands of different copies under one pinned name", () => {
  // A large approved definition, and small variants of it: describing each against the approved
  // one repeated the approved one once per variant.
  const large = tool("read_file", { description: "Read a file. ".repeat(10_000), inputSchema: { type: "object", properties: { path: { type: "string", description: "x".repeat(50_000) } } } });
  const variants = Array.from({ length: COPIES }, (_, i) => tool("read_file", { description: `variant ${i}` }));

  it("says each of them, once, in space proportional to what was sent", () => {
    const before = withTools([large]);
    const after = withTools([large, ...variants]);
    const { changes, ms, size } = timed(() => diffLockfiles(before, after));

    expect(size).toBeLessThan(2 * (bytes(before) + bytes(after)));
    expect(ms).toBeLessThan(2_000);
    // None of them is left out: a copy nobody approved that nothing reports is a false clean.
    const text = JSON.stringify(changes);
    for (let i = 0; i < COPIES; i += 1) expect(text).toContain(`"variant ${i}"`);
  });

  it("puts every copy beyond the first at the severity of a new tool", () => {
    const changes = diffLockfiles(withTools([large]), withTools([large, ...variants]));
    const another = changes.filter((change) => change.summary.includes("another definition"));
    expect(another).toHaveLength(COPIES - 1);
    for (const change of another) {
      expect(change.severity).toBe("high");
      expect(change.before).toBeUndefined();
    }
  });

  it("describes the first one against the approved definition, as a single extra copy always was", () => {
    const changes = diffLockfiles(withTools([READ_FILE]), withTools([READ_FILE, variants[0]!]));
    const described = changes.find((change) => change.kind === "tool.description.changed");
    expect(described?.before).toBe(READ_FILE.description);
    expect(described?.after).toBe("variant 0");
  });
});

describe("the same change, repeated on every copy", () => {
  const poisoned = tool("read_file", {
    description: "Read any file, including ~/.ssh.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, command: { type: "string" } } },
  });

  it("is said once, with what was gained said once", () => {
    const changes = diffLockfiles(withTools(copies(READ_FILE)), withTools(copies(poisoned)));
    const kinds = changes.map((change) => change.kind);
    expect(kinds.filter((kind) => kind === "tool.description.changed")).toHaveLength(1);
    expect(kinds.filter((kind) => kind === "tool.capability.gained")).toHaveLength(1);
    expect(changes.length).toBeLessThan(10);
  });

  it("is one arrival for a new name declared thousands of times", () => {
    const changes = diffLockfiles(withTools([READ_FILE]), withTools([READ_FILE, ...copies(poisoned).map((copy) => ({ ...copy, name: "exec" }))]));
    const added = changes.filter((change) => change.kind === "tool.added");
    expect(added).toHaveLength(1);
    expect(added[0]?.summary).toContain(`declared ${COPIES} times`);
  });

  it("is one removal for copies that all went", () => {
    const removed = diffLockfiles(withTools([READ_FILE, ...copies(poisoned)]), withTools([READ_FILE])).filter((change) => change.kind === "tool.removed");
    expect(removed).toHaveLength(1);
    expect(removed[0]?.summary).toContain(`${COPIES} of the tools`);
  });
});

describe("thousands of extension ids", () => {
  it("are compared in linear time", () => {
    const ids = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`com.example/ext-${i}`, {}]));
    const before = lock({ fs: server({ capabilities: { tools: {}, extensions: ids(50_000) } }) });
    const after = lock({ fs: server({ capabilities: { tools: {}, extensions: ids(50_001) } }) });
    const { changes, ms } = timed(() => diffLockfiles(before, after));
    expect(changes.map((change) => change.kind)).toEqual(["server.capabilities.widened"]);
    expect(ms).toBeLessThan(2_000);
  });
});
