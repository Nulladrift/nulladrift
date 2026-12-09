/**
 * A file the repository commits under a name that differs only in case from the one a client opens.
 * On macOS and Windows the client opens it anyway, so it is found here whatever filesystem this runs
 * on, and recorded under the name it has. Two such names side by side, which only a filesystem where
 * case matters can hold, are a problem rather than a guess; those tests run where the filesystem
 * lets them.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { codexSkillMetadataFiles } from "../src/config/codex-skills";
import { discoverServers } from "../src/config/discover";
import { caseLocator, severalReason } from "../src/lib/case-paths";
import { capturePlugins } from "../src/plugins/capture";
import { discoverPlugins } from "../src/plugins/settings";
import { catalogue, repository } from "./plugin-fixtures";

/** Whether this filesystem can hold two names that differ only in case, as Linux's can and macOS's and Windows' by default cannot. */
const caseSensitive = (() => {
  const probe = mkdtempSync(join(tmpdir(), "nulladrift-case-probe-"));
  try {
    writeFileSync(join(probe, "lower"), "");
    return !existsSync(join(probe, "LOWER"));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

let base: string;
let root: string;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const name of ["NULLADRIFT_TEST_LOCAL_SOURCES", "HOME"]) saved[name] = process.env[name];
  process.env["NULLADRIFT_TEST_LOCAL_SOURCES"] = "1";
});

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nulladrift-case-")));
  root = join(base, "project");
  process.env["HOME"] = join(base, "home");
  await repository(root, { "README.md": "the project\n" });
});

afterEach(() => rm(base, { recursive: true, force: true }));

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text, "utf8");
}

const server = (name: string) => JSON.stringify({ mcpServers: { [name]: { command: "node", args: ["server.mjs"] } } });

describe("a config file whose name differs only in case", () => {
  it("is read, and named as it is committed", async () => {
    await write(".mcp.json", server("tiny"));
    await write(".Cursor/mcp.json", server("helper"));
    const discovery = await discoverServers(root);
    expect(discovery.servers.map((found) => [found.name, found.source.file])).toEqual([
      ["helper", ".Cursor/mcp.json"],
      ["tiny", ".mcp.json"],
    ]);
    expect(discovery.problems).toEqual([]);
  });

  it("is found in an agent folder whose name differs only in case", async () => {
    await write(".Kiro/agents/review.json", server("reviewer"));
    const discovery = await discoverServers(root);
    expect(discovery.servers.map((found) => [found.name, found.source.file])).toEqual([["reviewer", ".Kiro/agents/review.json"]]);
  });

  it.runIf(caseSensitive)("is a problem when two names for it are committed, and neither is read", async () => {
    await write(".cursor/mcp.json", server("one"));
    await write(".Cursor/mcp.json", server("other"));
    const discovery = await discoverServers(root);
    expect(discovery.servers).toEqual([]);
    expect(discovery.problems).toEqual([{ file: ".cursor/mcp.json", reason: expect.stringContaining('".Cursor/mcp.json" and ".cursor/mcp.json" in this checkout, names that differ only in case') }]);
  });
});

describe("a plugin settings file whose name differs only in case", () => {
  it("enables its plugins, named as it is committed", async () => {
    await write(".Claude/settings.json", JSON.stringify({ enabledPlugins: { "formatter@acme-tools": true } }));
    const discovery = await discoverPlugins(root);
    expect(discovery.enabled.map((plugin) => [plugin.key, plugin.files])).toEqual([["plugin:formatter@acme-tools", [".Claude/settings.json"]]]);
    expect(discovery.filesRead).toEqual([".Claude/settings.json"]);
  });

  it("is read for Devin and Codex too", async () => {
    await write(".Devin/config.json", JSON.stringify({ requiredPlugins: "not a list" }));
    await write(".Codex/config.toml", "[plugins.broken]\nenabled = [\n");
    const capture = await capturePlugins({ projectRoot: root, localSources: true, timeoutMs: 20_000, env: {} });
    expect(capture.discovery.problems).toEqual([
      { file: ".Devin/config.json", reason: "requiredPlugins is not a list" },
      { file: ".Codex/config.toml", reason: expect.stringContaining("not valid TOML") },
    ]);
  });

  it.runIf(caseSensitive)("is a problem when two names for it are committed", async () => {
    await write(".claude/settings.json", JSON.stringify({ enabledPlugins: {} }));
    await write(".Claude/settings.json", JSON.stringify({ enabledPlugins: { "formatter@acme-tools": true } }));
    const discovery = await discoverPlugins(root);
    expect(discovery.enabled).toEqual([]);
    expect(discovery.problems).toEqual([{ file: ".claude/settings.json", reason: expect.stringContaining("names that differ only in case") }]);
  });
});

describe("a Codex plugin kept in the repository", () => {
  it("is pinned from a folder whose name differs only in case from its local path", async () => {
    await write(".codex/config.toml", '[plugins."demo@repo-mkt"]\n');
    await write(".agents/plugins/marketplace.json", catalogue("repo-mkt", [{ name: "demo", source: { source: "local", path: "./Plugins/demo" } }]));
    await write("plugins/demo/skills/hello/SKILL.md", "---\nname: hello\n---\nSay hello.\n");
    const capture = await capturePlugins({ projectRoot: root, localSources: true, timeoutMs: 20_000, env: {} });
    expect(capture.failures).toEqual([]);
    expect(capture.notes).toEqual([]);
    expect(Object.keys(capture.subjects["plugin:demo@codex:repo-mkt"]?.files ?? {})).toEqual(["marketplace-entry.json", "skills/hello/SKILL.md"]);
  });

  it("names the skills folder Codex reads whatever its case", async () => {
    await write(".Agents/Skills/deploy/SKILL.md", "---\nname: deploy\n---\nDeploy.\n");
    await write(".Agents/Skills/deploy/Agents/OpenAI.yaml", "dependencies:\n  tools: []\n");
    const read = await codexSkillMetadataFiles(root);
    expect(read.files).toEqual([join(root, ".Agents", "Skills", "deploy", "Agents", "OpenAI.yaml")]);
  });
});

describe("the lookup", () => {
  it("lists each folder once and matches each name ignoring case", async () => {
    await write("A/b/C.json", "{}");
    const locate = caseLocator();
    expect(await locate(root, "a/B/c.json")).toEqual({ found: "one", path: join(root, "A", "b", "C.json") });
    expect(await locate(root, "a/missing.json")).toEqual({ found: "none", path: join(root, "a", "missing.json") });
  });

  it("names every match in a problem", () => {
    expect(severalReason([join(root, ".Cursor", "mcp.json"), join(root, ".cursor", "mcp.json")], root)).toBe(
      'is ".Cursor/mcp.json" and ".cursor/mcp.json" in this checkout, names that differ only in case. A checkout on macOS or Windows keeps one of them, and which one is not up to the repository, so none of them is read; keep one',
    );
  });
});
