/**
 * The lock format with a plugin in it: written as version 3 only then, refused by a reader that
 * understands 2 with the message telling it to upgrade, valid against the published JSON Schema,
 * and refused when a stored digest no longer matches the files beside it.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { reseal } from "@nulladrift/core";
import { beforeAll, describe, expect, it } from "vitest";
import { LockfileError, parseLockfile, readLockfile, serializeLockfile } from "../src/lock/io";
import type { LockedPlugin, Lockfile } from "../src/lock/types";
import { lockOfTools, makeTool } from "./helpers";

const SCHEMA_URL = new URL("../../../schema/mcp.lock.schema.json", import.meta.url);
let validate: (data: unknown) => boolean;
let errorsOf: () => string;

beforeAll(async () => {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const compiled = ajv.compile(JSON.parse(await readFile(fileURLToPath(SCHEMA_URL), "utf8")) as object);
  validate = (data) => compiled(data) as boolean;
  errorsOf = () => JSON.stringify(compiled.errors, null, 2);
});

const plugin: LockedPlugin = reseal({
  kind: "plugin",
  source: { client: "claude-code", file: ".claude/settings.json", scope: "project", alsoIn: [".github/copilot/settings.json"] },
  marketplace: { source: { source: "github", repo: "acme/tools", ref: "main" }, commit: "9".repeat(40) },
  origin: { type: "github", repo: "acme/formatter", requested: "v2.0.0", commit: "a".repeat(40) },
  version: "2.0.0",
  files: {
    "marketplace-entry.json": `sha256:${"1".repeat(64)}`,
    ".claude-plugin/plugin.json": `sha256:${"2".repeat(64)}`,
    "skills/format/SKILL.md": `sha256:${"3".repeat(64)}`,
    "hooks/hooks.json": `sha256:${"4".repeat(64)}`,
  },
  digest: "",
});

function withPlugin(): Lockfile {
  const lock = lockOfTools([makeTool({ name: "read_file" })]);
  return { ...lock, subjects: { ...lock.subjects, "plugin:formatter@acme-tools": plugin } };
}

describe("lockfileVersion", () => {
  it("is 2 for a lock without plugins and 3 for one that pins a plugin, whatever the caller says", () => {
    const servers = lockOfTools([makeTool({ name: "read_file" })]);
    expect(JSON.parse(serializeLockfile({ ...servers, lockfileVersion: 3 })).lockfileVersion).toBe(2);
    expect(JSON.parse(serializeLockfile({ ...withPlugin(), lockfileVersion: 2 })).lockfileVersion).toBe(3);
  });

  it("is refused by a build that understands 2, with the message saying to upgrade", () => {
    const text = serializeLockfile(withPlugin());
    expect(() => parseLockfile(text, "mcp.lock", [2])).toThrow(
      new LockfileError("mcp.lock is lockfileVersion 3; this build understands 2. Upgrade nulladrift rather than letting it guess."),
    );
  });

  it("is read back by this build, both versions, and refused past 5", () => {
    const text = serializeLockfile(withPlugin());
    expect(parseLockfile(text, "mcp.lock").subjects["plugin:formatter@acme-tools"]).toEqual(plugin);
    expect(parseLockfile(serializeLockfile(lockOfTools([])), "mcp.lock").lockfileVersion).toBe(2);
    // Version 4 is a lock holding a plugin's server (plugin-server-lock.test.ts), 5 one measured in a sandbox (plugin-sandbox-lock.test.ts); 6 is nothing this build knows.
    expect(() => parseLockfile(text.replace('"lockfileVersion": 3', '"lockfileVersion": 6'), "mcp.lock")).toThrow(/understands 2, 3, 4 and 5\. Upgrade nulladrift/);
  });
});

describe("a plugin in the lock", () => {
  it("prints what it is and where it came from first, then its files sorted by path", () => {
    const text = serializeLockfile(withPlugin());
    const start = text.indexOf('"plugin:formatter@acme-tools"');
    const entry = text.slice(start);
    const order = ['"kind"', '"source"', '"marketplace"', '"origin"', '"version"', '"files"', '"digest"'].map((key) => entry.indexOf(key));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(entry.indexOf('".claude-plugin/plugin.json"')).toBeLessThan(entry.indexOf('"skills/format/SKILL.md"'));
    // The marketplace's own source is in its declared order, not the order a configured subject's source uses.
    expect(entry.indexOf('"source": "github"')).toBeLessThan(entry.indexOf('"repo": "acme/tools"'));
  });

  it("validates against the published JSON Schema", () => {
    expect(validate(JSON.parse(serializeLockfile(withPlugin()))), errorsOf()).toBe(true);
    const acknowledged: Lockfile = { ...withPlugin(), unaudited: { "plugin:runner@acme-tools": { plugin: { marketplace: { source: "github", repo: "acme/tools" }, origin: { source: "command", command: "x" } } } } };
    expect(validate(JSON.parse(serializeLockfile(acknowledged))), errorsOf()).toBe(true);
  });

  it("is refused when a file's hash was edited and the digest left alone", async () => {
    const text = serializeLockfile(withPlugin()).replace(`"sha256:${"3".repeat(64)}"`, `"sha256:${"5".repeat(64)}"`);
    const dir = await mkdtemp(join(tmpdir(), "nulladrift-plugin-lock-"));
    try {
      await writeFile(join(dir, "mcp.lock"), text, "utf8");
      await expect(readLockfile(join(dir, "mcp.lock"))).rejects.toThrow(/the digest stored for "plugin:formatter@acme-tools" does not match/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a file path that leaves the plugin", () => {
    const text = serializeLockfile(withPlugin()).replace('"hooks/hooks.json"', '"../hooks.json"');
    expect(() => parseLockfile(text, "mcp.lock")).toThrow(/files\.\.\.\/hooks\.json: Invalid key/);
  });
});
