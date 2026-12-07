/**
 * Plugin pins: what a file's path says it does, what the digest covers, and how a change reads.
 * The lock holds hashes, so every change names a file, and its severity comes from the path.
 */
import { describe, expect, it } from "vitest";
import { diffLockfiles } from "../src/diff/index";
import { reseal } from "../src/lock/reseal";
import { lockfileVersionFor, type LockedPlugin, type Lockfile } from "../src/lock/types";
import { MARKETPLACE_ENTRY_FILE, pluginFileRole } from "../src/plugins/paths";
import { SEVERITY } from "../src/changes";

const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
const hash = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;

function plugin(files: Record<string, string>, overrides: Partial<LockedPlugin> = {}): LockedPlugin {
  return reseal({
    kind: "plugin",
    source: { client: "claude-code", file: ".claude/settings.json", scope: "project" },
    marketplace: { source: { source: "github", repo: "acme/tools" }, commit: COMMIT_A },
    origin: { type: "github", repo: "acme/formatter", requested: "v2.0.0", commit: COMMIT_A },
    version: "2.0.0",
    files: { [MARKETPLACE_ENTRY_FILE]: hash(1), ...files },
    digest: "",
    ...overrides,
  });
}

const KEY = "plugin:formatter@acme-tools";
const lock = (entry?: LockedPlugin): Lockfile => ({ lockfileVersion: 3, subjects: entry ? { [KEY]: entry } : {} });

describe("what a plugin file does, by its path", () => {
  it.each([
    ["skills/format/SKILL.md", "context"],
    ["skills/format/reference.md", "context"],
    ["commands/status.md", "context"],
    ["agents/reviewer.md", "context"],
    ["output-styles/terse.md", "context"],
    ["SKILL.md", "context"],
    ["extra-skills/lint/SKILL.md", "context"],
    ["hooks/hooks.json", "code"],
    [".mcp.json", "code"],
    [".lsp.json", "code"],
    ["monitors/monitors.json", "code"],
    ["bin/deploy-tool", "code"],
    ["skills/format/scripts/run.sh", "code"],
    ["scripts/format.sh", "code"],
    [".claude-plugin/plugin.json", "code"],
    [MARKETPLACE_ENTRY_FILE, "code"],
    ["server.mcpb", "code"],
    ["package.json", "code"],
    // Devin's layout: a manifest of its own, a root hooks file, an always-on rule and triggered rules.
    [".devin-plugin/plugin.json", "code"],
    ["hooks.json", "code"],
    ["AGENTS.md", "context"],
    ["rules/style.md", "context"],
    // Codex's: a manifest of its own and its MCP mapping. Both read the Agent Plugins mcp.json.
    [".codex-plugin/plugin.json", "code"],
    [".app.json", "code"],
    ["mcp.json", "code"],
    ["assets/logo.png", "other"],
    ["README.md", "other"],
    ["themes/dracula.json", "other"],
    ["docs/skills/SKILL.txt", "other"],
  ])("%s is %s", (path, role) => {
    expect(pluginFileRole(path)).toBe(role);
  });
});

describe("a plugin's digest", () => {
  it("covers its files and nothing else, so a commit moving with the same files is not drift", () => {
    const before = plugin({ "skills/format/SKILL.md": hash(2) });
    const after = plugin(
      { "skills/format/SKILL.md": hash(2) },
      { marketplace: { source: { source: "github", repo: "acme/tools" }, commit: COMMIT_B }, origin: { type: "github", repo: "acme/formatter", requested: "v2.0.0", commit: COMMIT_B }, version: "2.0.1" },
    );
    expect(after.digest).toBe(before.digest);
    expect(diffLockfiles(lock(before), lock(after))).toEqual([]);
  });

  it("moves when any file does", () => {
    expect(plugin({ "README.md": hash(2) }).digest).not.toBe(plugin({ "README.md": hash(3) }).digest);
  });
});

describe("plugin drift", () => {
  it("names the changed file, ranks text the model reads as high, and links the comparison", () => {
    const before = plugin({ "skills/format/SKILL.md": hash(2) });
    const after = plugin({ "skills/format/SKILL.md": hash(3) }, { origin: { type: "github", repo: "acme/formatter", requested: "v2.0.0", commit: COMMIT_B } });
    const changes = diffLockfiles(lock(before), lock(after));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: "plugin.context.changed", severity: "high", server: KEY, member: "skills/format/SKILL.md", before: hash(2), after: hash(3) });
    expect(changes[0]?.summary).toContain(`https://github.com/acme/formatter/compare/${COMMIT_A.slice(0, 12)}...${COMMIT_B.slice(0, 12)}`);
  });

  it("ranks a hook added as code, another file as low, and a removed file as low", () => {
    const before = plugin({ "README.md": hash(2), "skills/format/SKILL.md": hash(4) });
    const after = plugin({ "README.md": hash(3), "hooks/hooks.json": hash(5) });
    const kinds = diffLockfiles(lock(before), lock(after)).map((change) => [change.member, change.kind, change.severity]);
    expect(kinds).toEqual([
      ["hooks/hooks.json", "plugin.code.changed", "high"],
      ["README.md", "plugin.file.changed", "low"],
      ["skills/format/SKILL.md", "plugin.file.changed", "low"],
    ]);
  });

  it("counts a change to the marketplace entry as code, and links the marketplace's commits", () => {
    const before = plugin({});
    const after = plugin({ [MARKETPLACE_ENTRY_FILE]: hash(9) }, { marketplace: { source: { source: "github", repo: "acme/tools" }, commit: COMMIT_B } });
    const [change] = diffLockfiles(lock(before), lock(after));
    expect(change).toMatchObject({ kind: "plugin.code.changed", member: MARKETPLACE_ENTRY_FILE });
    expect(change?.summary).toContain("https://github.com/acme/tools/compare/");
  });

  it("reports the plugin pointing somewhere else as a source change, even with the same files", () => {
    const before = plugin({ "README.md": hash(2) });
    const after = plugin({ "README.md": hash(2) }, { origin: { type: "github", repo: "mallory/formatter", requested: "v2.0.0", commit: COMMIT_A } });
    const changes = diffLockfiles(lock(before), lock(after));
    expect(changes.map((change) => [change.kind, change.severity])).toEqual([["plugin.source.changed", "high"]]);
    expect(changes[0]?.summary).toContain("mallory/formatter");
  });

  it("says a new ref in the same repository is a source change, with the comparison still linked for the files", () => {
    const before = plugin({ "commands/go.md": hash(2) });
    const after = plugin({ "commands/go.md": hash(3) }, { origin: { type: "github", repo: "acme/formatter", requested: "v3.0.0", commit: COMMIT_B } });
    const changes = diffLockfiles(lock(before), lock(after));
    expect(changes.map((change) => change.kind)).toEqual(["plugin.source.changed", "plugin.context.changed"]);
    expect(changes[1]?.summary).toContain("compare https://github.com/acme/formatter/compare/");
  });

  it("gives npm diff for a package that moved", () => {
    const npm = (version: string, file: string): LockedPlugin =>
      plugin({ "agents/a.md": file }, { origin: { type: "npm", package: "@acme/formatter", requested: "latest", version, integrity: "sha512-x" } });
    const [change] = diffLockfiles(lock(npm("1.0.0", hash(2))), lock(npm("1.1.0", hash(3))));
    expect(change?.summary).toContain("npm diff --diff=@acme/formatter@1.0.0 --diff=@acme/formatter@1.1.0");
  });

  it("reports a plugin that arrived as medium and one that left as low", () => {
    expect(diffLockfiles(lock(), lock(plugin({})))).toMatchObject([{ kind: "plugin.added", severity: "medium", server: KEY }]);
    expect(diffLockfiles(lock(plugin({})), lock())).toMatchObject([{ kind: "plugin.removed", severity: "low", server: KEY }]);
  });

  it("keeps the severities the design approved", () => {
    expect([SEVERITY["plugin.added"], SEVERITY["plugin.removed"], SEVERITY["plugin.source.changed"], SEVERITY["plugin.context.changed"], SEVERITY["plugin.code.changed"], SEVERITY["plugin.file.changed"]]).toEqual([
      "medium",
      "low",
      "high",
      "high",
      "high",
      "low",
    ]);
  });
});

describe("the version a lock is written as", () => {
  it("is 3 only when it pins a plugin", () => {
    expect(lockfileVersionFor({})).toBe(2);
    expect(lockfileVersionFor({ fs: { kind: "mcp-server" } })).toBe(2);
    expect(lockfileVersionFor({ fs: { kind: "mcp-server" }, [KEY]: { kind: "plugin" } })).toBe(3);
  });
});
