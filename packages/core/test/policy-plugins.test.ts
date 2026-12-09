/**
 * Plugin allowlists, and the servers a plugin brings, in the client policies.
 *
 * A plugin is allowed by the marketplace it comes from, written as the repository declares it; a
 * plugin's server is allowed like any server once both it and its plugin are approved. The same
 * function builds the input from a lock (the CLI) and from lists (the control plane), so the two
 * write the same bytes for the same approvals. Expected files are written out in full where the
 * bytes are the point.
 */
import { describe, expect, it } from "vitest";
import {
  CODEX_REFUSE_UNLISTED,
  CODEX_REFUSE_UNLISTED_PLUGIN,
  compareCodexRequirements,
  comparePolicy,
  generatePolicies,
  hasDrift,
  marketplaceEntry,
  PLUGIN_SERVER_UNWRAPPABLE,
  pluginFormat,
  pluginId,
  pluginServerName,
  POLICY_CLIENTS,
  policyDigest,
  policyInput,
  policyInputFromLock,
  wrapPolicyInput,
  type PolicyFile,
} from "../src/index";
import type { LockedMarketplaceSource, LockedPlugin, LockedPluginOrigin, LockedSubject, Lockfile, LockedTransport } from "../src/lock/types";
import { lock, server } from "./builders";

const COMMIT = "9c1e".padEnd(40, "0");
const ORIGIN_COMMIT = "a1b2".padEnd(40, "0");
const FORMATTER = "plugin:formatter@acme-tools";
const LINEAR = "plugin:linear@codex:openai-curated";

function plugin(marketplace: LockedMarketplaceSource, origin: LockedPluginOrigin = { type: "relative", path: "plugins/x", commit: COMMIT }): LockedPlugin {
  return {
    kind: "plugin",
    source: { client: "claude-code", file: ".claude/settings.json", scope: "project" },
    marketplace: { source: marketplace, commit: COMMIT },
    origin,
    files: { "marketplace-entry.json": `sha256:${"1".repeat(64)}` },
    digest: `sha256:${"2".repeat(64)}`,
  };
}

/** A server a plugin brings, keyed `<plugin key> › <server>` with `source.plugin`, as the CLI pins it. */
function pluginServer(pluginKey: string, transport: LockedTransport) {
  return server({ source: { client: "claude-code", file: `${pluginKey} › .mcp.json`, scope: "project", plugin: pluginKey }, transport });
}

function withSubjects(subjects: Record<string, LockedSubject>, unaudited?: Lockfile["unaudited"]): Lockfile {
  return { ...lock({}), lockfileVersion: 4, subjects, ...(unaudited ? { unaudited } : {}) } as Lockfile;
}

const file = (files: PolicyFile[], path: string): string => {
  const found = files.find((candidate) => candidate.path === path);
  if (!found) throw new Error(`no file ${path}`);
  return found.content;
};
const claude = (files: PolicyFile[]) => JSON.parse(file(files, "claude-code/managed-settings.d/50-nulladrift.json")) as Record<string, unknown>;
const copilot = (files: PolicyFile[]) => JSON.parse(file(files, "copilot/managed-settings.json")) as Record<string, unknown>;
const codex = (files: PolicyFile[]) => file(files, "codex/requirements.toml");

/** A lock with one configured server, a pinned plugin from a commit-pinned marketplace, and its remote server. */
function approved(): Lockfile {
  return withSubjects({
    filesystem: server({ transport: { type: "stdio", command: "npx", args: ["-y", "fs-server@1.0.0"] } }),
    [FORMATTER]: plugin({ source: "github", repo: "acme/tools", ref: COMMIT }),
    [`${FORMATTER} › rootly`]: pluginServer(FORMATTER, { type: "http", url: "https://mcp.rootly.com/mcp" }),
  });
}

describe("plugin keys", () => {
  it("tells which client reads a plugin by the prefix its reader writes, and names it as that client does", () => {
    expect(pluginFormat(FORMATTER)).toBe("claude");
    expect(pluginFormat(LINEAR)).toBe("codex");
    expect(pluginFormat("plugin:helper@devin:git@github.com:acme/helper")).toBe("devin");
    expect(pluginFormat(`${FORMATTER} › rootly`)).toBeUndefined();
    expect(pluginFormat("filesystem")).toBeUndefined();
    expect(pluginId(FORMATTER)).toBe("formatter@acme-tools");
    expect(pluginId(LINEAR)).toBe("linear@openai-curated");
    expect(pluginServerName(`${FORMATTER} › rootly`)).toBe("rootly");
    expect(pluginServerName(`${FORMATTER} › rootly (copilot)`)).toBe("rootly");
    expect(pluginServerName(FORMATTER)).toBeUndefined();
  });
});

describe("the files for an approved plugin", () => {
  const { files, notes } = generatePolicies(policyInputFromLock(approved()), POLICY_CLIENTS);

  it("writes Claude Code's drop-in with the marketplace as declared, the plugin's server, and no plugin force-enabled", () => {
    expect(file(files, "claude-code/managed-settings.d/50-nulladrift.json")).toBe(
      `{
  "allowManagedMcpServersOnly": true,
  "allowedMcpServers": [
    {
      "serverCommand": [
        "npx",
        "-y",
        "fs-server@1.0.0"
      ]
    },
    {
      "serverUrl": "https://mcp.rootly.com/mcp"
    }
  ],
  "deniedMcpServers": [],
  "strictKnownMarketplaces": [
    {
      "source": "github",
      "repo": "acme/tools",
      "ref": "${COMMIT}"
    }
  ],
  "enabledPlugins": {},
  "disableCommandPluginSources": true
}
`,
    );
    expect(notes).toEqual([]);
  });

  it("writes the same plugin keys into Copilot's file", () => {
    const settings = copilot(files);
    expect(settings["strictKnownMarketplaces"]).toEqual(claude(files)["strictKnownMarketplaces"]);
    expect(settings["enabledPlugins"]).toEqual({});
    expect(settings["allowedMcpServers"]).toEqual([{ serverCommand: ["npx", "-y", "fs-server@1.0.0"] }, { serverUrl: "https://mcp.rootly.com/mcp" }]);
    expect(settings).not.toHaveProperty("disableCommandPluginSources");
  });

  it("keeps a plugin's servers out of Cursor, which may not load these plugins, and out of Codex's top-level list", () => {
    expect(file(files, "cursor/dashboard-allowlist.txt")).toBe("npx -y fs-server@1.0.0\n");
    expect(codex(files)).not.toContain("rootly");
  });

  it("reports nothing floating for a marketplace declared at a commit", () => {
    expect(policyInputFromLock(approved()).floating).toEqual([]);
  });
});

describe("what floats, and what can't be named", () => {
  const floatsOf = (marketplace: LockedMarketplaceSource, origin?: LockedPluginOrigin) => policyInputFromLock(withSubjects({ [FORMATTER]: plugin(marketplace, origin) })).floating;

  it("reports a marketplace on a branch, on its default branch, or fetched from a URL, and keeps it as declared", () => {
    expect(floatsOf({ source: "github", repo: "acme/tools", ref: "main" })).toEqual([{ subject: FORMATTER, kind: "plugin", asked: "marketplace github acme/tools at main" }]);
    expect(floatsOf({ source: "git", url: "https://git.example.com/tools.git" })).toEqual([{ subject: FORMATTER, kind: "plugin", asked: "marketplace https://git.example.com/tools.git on its default branch" }]);
    expect(floatsOf({ source: "url", url: "https://plugins.example.com/marketplace.json" })[0]?.asked).toMatch(/fetched from a URL/);
    const input = policyInputFromLock(withSubjects({ [FORMATTER]: plugin({ source: "github", repo: "acme/tools", ref: "main", path: "catalog/marketplace.json" }) }));
    expect(claude(generatePolicies(input, ["claude-code"]).files)["strictKnownMarketplaces"]).toEqual([{ source: "github", repo: "acme/tools", ref: "main", path: "catalog/marketplace.json" }]);
  });

  it("names the official marketplace with no ref or path, and says it follows its default branch", () => {
    const key = "plugin:github@claude-plugins-official";
    const input = policyInputFromLock(withSubjects({ [key]: plugin({ source: "github", repo: "anthropics/claude-plugins-official", builtIn: true }) }));
    expect(claude(generatePolicies(input, ["claude-code"]).files)["strictKnownMarketplaces"]).toEqual([{ source: "github", repo: "anthropics/claude-plugins-official" }]);
    expect(input.floating).toEqual([{ subject: key, kind: "plugin", asked: "marketplace github anthropics/claude-plugins-official on its default branch" }]);
  });

  it("reports a plugin's own source that is not a commit or an exact version, with the exact form the lock saw", () => {
    const pinned = { source: "github" as const, repo: "acme/tools", ref: COMMIT };
    expect(floatsOf(pinned, { type: "github", repo: "acme/formatter", requested: "v2.0.0", commit: ORIGIN_COMMIT })).toEqual([
      { subject: FORMATTER, kind: "plugin", asked: "its files from github acme/formatter at v2.0.0", exact: `sha ${ORIGIN_COMMIT}` },
    ]);
    expect(floatsOf(pinned, { type: "npm", package: "@acme/formatter", requested: "^2.0.0", version: "2.1.0" })).toEqual([
      { subject: FORMATTER, kind: "plugin", asked: "its files from npm @acme/formatter@^2.0.0", exact: "version 2.1.0" },
    ]);
    expect(floatsOf(pinned, { type: "github", repo: "acme/formatter", requested: ORIGIN_COMMIT, commit: ORIGIN_COMMIT })).toEqual([]);
    expect(floatsOf(pinned, { type: "npm", package: "@acme/formatter", requested: "2.1.0", version: "2.1.0" })).toEqual([]);
  });

  it("leaves out a marketplace in the repository, one declared inline, and a Devin plugin, with each plugin's servers", () => {
    const devin = "plugin:helper@devin:acme/helper";
    const input = policyInputFromLock(
      withSubjects({
        "plugin:a@in-repo": plugin({ source: "directory", path: "./plugins" }),
        "plugin:b@inline": plugin({ source: "settings" }),
        [devin]: plugin({ source: "github", repo: "acme/helper" }),
        [`${devin} › docs`]: pluginServer(devin, { type: "http", url: "https://docs.example.com/mcp" }),
      }),
    );
    expect(input.plugins).toEqual([]);
    expect(input.allow).toEqual([]);
    expect(input.skipped).toEqual([
      { subject: "plugin:a@in-repo", kind: "plugin", reason: expect.stringMatching(/folder in the repository.*pathPattern/) },
      { subject: "plugin:b@inline", kind: "plugin", reason: expect.stringMatching(/declared inline in the settings/) },
      { subject: devin, kind: "plugin", reason: expect.stringMatching(/Devin's plugin policy/) },
      { subject: `${devin} › docs`, kind: "plugin-server", reason: `its plugin ${devin} is left out of every policy` },
    ]);
  });

  it("names a local marketplace by an absolute path, and never a repository written as a wildcard", () => {
    expect(marketplaceEntry({ source: "directory", path: "/opt/marketplace" })).toEqual({ source: "directory", path: "/opt/marketplace" });
    expect(marketplaceEntry({ source: "file", path: "~/plugins/marketplace.json" })).toHaveProperty("reason");
    expect(marketplaceEntry({ source: "github", repo: "acme/*" })).toEqual({ reason: expect.stringMatching(/wildcard/) });
    expect(marketplaceEntry({ source: "git", url: "https://git.example.com/a.git\nhttps://evil" })).toEqual({ reason: expect.stringMatching(/control character/) });
  });

  it("refuses a plugin the lock agreed to leave unpinned because its source is a command, and allows one unpinned for another reason", () => {
    const input = policyInputFromLock(
      withSubjects({}, {
        "plugin:runner@acme-tools": { plugin: { marketplace: { source: "github", repo: "acme/tools", ref: COMMIT }, origin: { source: "command", command: "make-plugin" } } },
        "plugin:offline@acme-tools": { plugin: { marketplace: { source: "github", repo: "acme/tools", ref: COMMIT }, origin: { source: "github", repo: "acme/offline" } } },
      }),
    );
    expect(input.plugins.map((entry) => entry.key)).toEqual(["plugin:offline@acme-tools"]);
    expect(input.skipped).toEqual([{ subject: "plugin:runner@acme-tools", kind: "plugin", reason: expect.stringMatching(/`command` source.*disableCommandPluginSources/) }]);
  });

  it("names a marketplace several approved plugins share once", () => {
    const shared = { source: "github" as const, repo: "acme/tools", ref: COMMIT };
    const input = policyInputFromLock(withSubjects({ "plugin:a@acme-tools": plugin(shared), "plugin:b@acme-tools": plugin(shared) }));
    expect(claude(generatePolicies(input, ["claude-code"]).files)["strictKnownMarketplaces"]).toHaveLength(1);
  });
});

describe("the servers a plugin brings", () => {
  it("allows one only with its plugin, and leaves out one that names the plugin's folder or a setting", () => {
    const lockfile = withSubjects({
      [FORMATTER]: plugin({ source: "github", repo: "acme/tools", ref: COMMIT }),
      [`${FORMATTER} › local`]: pluginServer(FORMATTER, { type: "stdio", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] }),
      [`${FORMATTER} › tenant`]: pluginServer(FORMATTER, { type: "http", url: "https://${user_config.host}/mcp" }),
      [`${FORMATTER} › pkg`]: pluginServer(FORMATTER, { type: "stdio", command: "npx", args: ["-y", "@acme/mcp@1.2.3"] }),
    });
    const input = policyInputFromLock(lockfile);
    expect(input.allow).toEqual([{ name: `${FORMATTER} › pkg`, command: ["npx", "-y", "@acme/mcp@1.2.3"], plugin: FORMATTER }]);
    // Said in the plugin's terms: the plugin writes the command, so "write the value itself" would be no advice.
    expect(input.skipped).toEqual([
      { subject: `${FORMATTER} › local`, kind: "plugin-server", reason: expect.stringMatching(/runs a file inside its plugin, whose folder differs on every machine/) },
      { subject: `${FORMATTER} › tenant`, kind: "plugin-server", reason: expect.stringMatching(/a setting each user fills in when installing the plugin/) },
    ]);
  });

  it("is not started through the launch wrapper, so a wrapped policy refuses a stdio one and keeps a remote one's URL", () => {
    const lockfile = approved();
    lockfile.subjects[`${FORMATTER} › pkg`] = pluginServer(FORMATTER, { type: "stdio", command: "npx", args: ["-y", "@acme/mcp@1.2.3"] });
    const wrapped = wrapPolicyInput(policyInputFromLock(lockfile), { command: ["npx", "-y", "nulladrift@0.24.0"], lock: "/etc/nulladrift/mcp.lock" });
    expect(wrapped.allow.map((entry) => entry.name)).toEqual(["filesystem", `${FORMATTER} › rootly`]);
    expect(wrapped.skipped).toEqual([{ subject: `${FORMATTER} › pkg`, kind: "plugin-server", reason: PLUGIN_SERVER_UNWRAPPABLE }]);
    expect(wrapped.plugins).toHaveLength(1);
  });
});

describe("Codex", () => {
  const curated = { source: "github" as const, repo: "openai/plugins", path: ".agents/plugins/marketplace.json", builtIn: true as const };

  it("allows the marketplace by a git rule and a plugin's servers in the plugin's own table, refusing unlisted configured servers without an empty table", () => {
    const input = policyInputFromLock(
      withSubjects({
        [LINEAR]: plugin(curated),
        [`${LINEAR} › linear`]: pluginServer(LINEAR, { type: "http", url: "https://mcp.linear.app/mcp" }),
      }),
    );
    expect(codex(generatePolicies(input, ["codex"]).files)).toBe(`# MCP servers and plugin marketplaces approved in Nulladrift. Merge into requirements.toml; anything not listed here is disabled.

[mcp_servers."${CODEX_REFUSE_UNLISTED.name}".identity]
url = "${CODEX_REFUSE_UNLISTED.url}"

[marketplaces]
restrict_to_allowed_sources = true

[marketplaces.allowed_sources."nd-${ruleName(input)}"]
source = "git"
url = "https://github.com/openai/plugins.git"

[plugins."linear@openai-curated".mcp_servers."linear".identity]
url = "https://mcp.linear.app/mcp"
`);
  });

  it("gives an approved plugin with no server to name an empty table, which keeps Codex's filter on", () => {
    const input = policyInputFromLock(withSubjects({ [LINEAR]: plugin(curated), [`${LINEAR} › local`]: pluginServer(LINEAR, { type: "stdio", command: "./launch", args: ["${PLUGIN_ROOT}"] }) }));
    const toml = codex(generatePolicies(input, ["codex"]).files);
    expect(toml).toContain('[plugins."linear@openai-curated"]\nmcp_servers = {}\n');
    // No plugin server is allowed, so the empty top-level table that refuses every server is right here.
    expect(toml).toContain("\nmcp_servers = {}\n\n[marketplaces]");
    expect(toml).not.toContain(CODEX_REFUSE_UNLISTED.name);
  });

  it("leaves Claude Code's plugins out of Codex's file, and Codex's out of Claude Code's", () => {
    const input = policyInputFromLock(
      withSubjects({ ...approved().subjects, [LINEAR]: plugin(curated), [`${LINEAR} › linear`]: pluginServer(LINEAR, { type: "http", url: "https://mcp.linear.app/mcp" }) }),
    );
    const { files } = generatePolicies(input, ["claude-code", "codex"]);
    expect(JSON.stringify(claude(files))).not.toContain("linear");
    expect(JSON.stringify(claude(files))).not.toContain("openai/plugins");
    expect(codex(files)).not.toContain("rootly");
    expect(codex(files)).not.toContain("acme/tools");
    expect(codex(files)).toContain('[mcp_servers."filesystem".identity]');
  });

  it("says it cannot refuse one plugin, or allow a marketplace fetched from a URL", () => {
    const input = policyInput([], [], { approved: [{ key: "plugin:x@codex:hosted", marketplace: { source: "url", url: "https://plugins.example.com/marketplace.json" } }], refused: [{ key: LINEAR }] });
    const { notes } = generatePolicies(input, ["codex"]);
    expect(notes).toEqual([
      { subject: "plugin:x@codex:hosted", kind: "plugin", client: "codex", reason: expect.stringMatching(/not a file fetched from a URL/) },
      { subject: LINEAR, kind: "plugin", client: "codex", reason: expect.stringMatching(/no setting that refuses one plugin/) },
    ]);
  });
});

/** The rule name the export gives openai/plugins: a hash of the rule, so it does not move when other rules are added. */
function ruleName(input: ReturnType<typeof policyInput>): string {
  const match = /allowed_sources\."nd-([0-9a-f]{12})"/.exec(codex(generatePolicies(input, ["codex"]).files));
  expect(match).not.toBeNull();
  const again = /allowed_sources\."nd-([0-9a-f]{12})"/.exec(codex(generatePolicies(policyInputFromLock(withSubjects({ [LINEAR]: plugin({ source: "github", repo: "openai/plugins", builtIn: true }), [FORMATTER]: plugin({ source: "github", repo: "acme/tools", ref: COMMIT }) })), ["codex"]).files));
  expect(again?.[1]).toBe(match![1]);
  return match![1]!;
}

describe("refused plugins, from the control plane's rulings", () => {
  it("are refused by name in Claude Code and Copilot, and never force-enabled", () => {
    const input = policyInput([], [], { refused: [{ key: "plugin:legacy-helper@acme-tools" }, { key: "plugin:other@devin:acme/other" }] });
    const { files } = generatePolicies(input, ["claude-code", "copilot"]);
    expect(claude(files)["enabledPlugins"]).toEqual({ "legacy-helper@acme-tools": false });
    expect(copilot(files)["enabledPlugins"]).toEqual({ "legacy-helper@acme-tools": false });
    // An approved plugin adds its marketplace, never `true`, which would install it on every machine.
    const approvedToo = generatePolicies(policyInputFromLock(approved()), ["claude-code", "copilot"]).files;
    expect([claude(approvedToo)["enabledPlugins"], copilot(approvedToo)["enabledPlugins"]]).toEqual([{}, {}]);
  });
});

describe("one input from a lock or from lists", () => {
  it("writes the same bytes from the lock the CLI reads as from the rulings the control plane reads", () => {
    const fromLock = generatePolicies(policyInputFromLock(approved()), POLICY_CLIENTS).files;
    const fromLists = generatePolicies(
      policyInput(
        [
          { name: `${FORMATTER} › rootly`, transport: { type: "http", url: "https://mcp.rootly.com/mcp" } },
          { name: "filesystem", transport: { type: "stdio", command: "npx", args: ["-y", "fs-server@1.0.0"] } },
        ],
        [],
        { approved: [{ key: FORMATTER, marketplace: { source: "github", repo: "acme/tools", ref: COMMIT }, origin: { type: "relative", path: "plugins/x", commit: COMMIT } }] },
      ),
      POLICY_CLIENTS,
    ).files;
    expect(fromLists).toEqual(fromLock);
  });

  it("leaves out a server whose plugin the control plane has not approved", () => {
    const input = policyInput([{ name: `${FORMATTER} › rootly`, transport: { type: "http", url: "https://mcp.rootly.com/mcp" } }]);
    expect(input.allow).toEqual([]);
    expect(input.skipped).toEqual([{ subject: `${FORMATTER} › rootly`, kind: "plugin-server", reason: expect.stringMatching(/is not approved, and a plugin's server is allowed only with its plugin/) }]);
  });

  it("moves the digest when a plugin's approval changes", () => {
    const one = policyDigest(policyInputFromLock(approved()));
    const other = approved();
    other.subjects[FORMATTER] = plugin({ source: "github", repo: "acme/tools", ref: "main" });
    expect(policyDigest(policyInputFromLock(other))).not.toBe(one);
    expect(policyDigest(policyInputFromLock(approved()))).toBe(one);
  });
});

describe("comparing deployed plugin keys", () => {
  const expected = generatePolicies(policyInput([], [], { approved: [{ key: FORMATTER, marketplace: { source: "github", repo: "acme/tools", ref: COMMIT } }], refused: [{ key: "plugin:old@acme-tools" }] }), POLICY_CLIENTS).files;
  const want = file(expected, "claude-code/managed-settings.d/50-nulladrift.json");

  it("finds nothing in what export wrote, or with the allowlist under Claude Code's alias", () => {
    expect(hasDrift(comparePolicy("claude-code", want, want))).toBe(false);
    const aliased = { ...(JSON.parse(want) as Record<string, unknown>) };
    aliased["allowedMarketplaces"] = aliased["strictKnownMarketplaces"];
    delete aliased["strictKnownMarketplaces"];
    expect(hasDrift(comparePolicy("claude-code", want, JSON.stringify(aliased)))).toBe(false);
  });

  it("reports an extra marketplace, a missing one, a missing refusal and command sources allowed", () => {
    const deployed = { ...(JSON.parse(want) as Record<string, unknown>), strictKnownMarketplaces: [{ source: "github", repo: "acme/tools", ref: "main" }], enabledPlugins: {}, disableCommandPluginSources: false };
    const drift = comparePolicy("claude-code", want, JSON.stringify(deployed));
    expect(drift.allowsUnapproved).toEqual(["marketplace: github acme/tools at main"]);
    expect(drift.missesApproved).toEqual([`marketplace: github acme/tools at ${COMMIT}`]);
    expect(drift.missingDenials).toEqual(["plugin: old@acme-tools"]);
    expect(drift.problems).toEqual([expect.stringMatching(/`disableCommandPluginSources` is not `true`/)]);
  });

  it("reports a Copilot file with no marketplace allowlist", () => {
    const copilotWant = file(expected, "copilot/managed-settings.json");
    const deployed = { allowedMcpServers: [], deniedMcpServers: [], enabledPlugins: { "old@acme-tools": false } };
    expect(comparePolicy("copilot", copilotWant, JSON.stringify(deployed)).problems).toEqual([expect.stringMatching(/`strictKnownMarketplaces` is not set, so plugins may come from any marketplace/)]);
  });

  it("compares Codex's marketplace rules by what they allow and each plugin's servers, and reports the filters left off", () => {
    const parsedWant = {
      mcp_servers: { [CODEX_REFUSE_UNLISTED.name]: { identity: { url: CODEX_REFUSE_UNLISTED.url } } },
      marketplaces: { restrict_to_allowed_sources: true, allowed_sources: { "nd-aaaaaaaaaaaa": { source: "git", url: "https://github.com/openai/plugins.git" } } },
      plugins: { "linear@openai-curated": { mcp_servers: { linear: { identity: { url: "https://mcp.linear.app/mcp" } } } } },
    };
    const renamed = { ...parsedWant, marketplaces: { restrict_to_allowed_sources: true, allowed_sources: { mine: { source: "git", url: "https://github.com/openai/plugins.git" } } } };
    expect(hasDrift(compareCodexRequirements(parsedWant, renamed))).toBe(false);

    const loose = {
      mcp_servers: parsedWant.mcp_servers,
      marketplaces: { allowed_sources: { any: { source: "host_pattern", host_pattern: ".*" } } },
      plugins: { "linear@openai-curated": { enabled: true } },
    };
    const drift = compareCodexRequirements(parsedWant, loose);
    expect(drift.problems).toEqual([
      "`marketplaces.restrict_to_allowed_sources` is not true, so Codex installs plugins from any marketplace",
      "no plugin lists `mcp_servers`, so Codex allows every server every plugin brings",
    ]);
    expect(drift.allowsUnapproved).toEqual(["marketplace: host_pattern .*"]);
    expect(drift.missesApproved).toEqual(["marketplace: git https://github.com/openai/plugins.git", "plugin linear@openai-curated › linear: url https://mcp.linear.app/mcp"]);
  });
});

describe("Codex with nothing approved (fixed: 0.23.0 wrote no allowlist, and Codex allowed every server)", () => {
  /** What 0.23.0 wrote for a lock approving nothing: no `mcp_servers` table at all. */
  const BEFORE = "# MCP servers approved in Nulladrift. Merge into requirements.toml; servers not listed here are disabled.\n";

  it("now writes an empty allowlist, which refuses every server, and no marketplace", () => {
    const toml = codex(generatePolicies(policyInputFromLock(lock({})), ["codex"]).files);
    expect(toml).not.toBe(BEFORE);
    expect(toml).toBe(`# MCP servers and plugin marketplaces approved in Nulladrift. Merge into requirements.toml; anything not listed here is disabled.

mcp_servers = {}

[marketplaces]
restrict_to_allowed_sources = true

[plugins."${CODEX_REFUSE_UNLISTED_PLUGIN}"]
mcp_servers = {}
`);
    // Parsed, the old file has no table, which the comparison has always called an allowlist of nothing at all.
    expect(compareCodexRequirements({}, {}).problems).toEqual(["`mcp_servers` is not set, so Codex allows every MCP server"]);
    expect(hasDrift(compareCodexRequirements({ mcp_servers: {}, marketplaces: { restrict_to_allowed_sources: true } }, { mcp_servers: {}, marketplaces: { restrict_to_allowed_sources: true } }))).toBe(false);
  });
});

describe("Codex with no Codex plugin approved (fixed: up to 0.25.0, every plugin's servers started)", () => {
  /*
   * Codex filters a plugin's servers only by the plugin tables, and only once one of them has
   * `mcp_servers` (`filter_plugin_mcp_servers_by_requirements`); the top-level list never applies
   * to them, and an empty one disables them only while it stays empty. So with configured servers
   * approved and no Codex plugin, a bundled plugin or one installed from the workspace, which the
   * marketplace rules do not cover, started every server it brings.
   */
  const input = policyInputFromLock(approved());

  it("now gives a plugin that does not exist an empty table, which turns Codex's filter on for every plugin", () => {
    const toml = codex(generatePolicies(input, ["codex"]).files);
    expect(toml).toContain('[mcp_servers."filesystem".identity]');
    expect(toml.endsWith(`[plugins."${CODEX_REFUSE_UNLISTED_PLUGIN}"]\nmcp_servers = {}\n`)).toBe(true);
    // The Claude Code plugin approved beside it is not Codex's, so it adds no table of its own.
    expect(toml.match(/^\[plugins\./gm)).toHaveLength(1);
  });

  it("writes it with nothing approved too, so another requirements layer that adds servers leaves plugin servers off", () => {
    expect(codex(generatePolicies(policyInputFromLock(lock({})), ["codex"]).files)).toContain(`[plugins."${CODEX_REFUSE_UNLISTED_PLUGIN}"]\nmcp_servers = {}\n`);
  });

  it("is not written once an approved Codex plugin has a table, which already turns the filter on", () => {
    const toml = codex(generatePolicies(policyInputFromLock(withSubjects({ [LINEAR]: plugin({ source: "github", repo: "openai/plugins", builtIn: true }) })), ["codex"]).files);
    expect(toml).toContain('[plugins."linear@openai-curated"]\nmcp_servers = {}\n');
    expect(toml).not.toContain(CODEX_REFUSE_UNLISTED_PLUGIN);
  });

  it("reports a file deployed without it as leaving every plugin's servers on", () => {
    const expected = {
      mcp_servers: { filesystem: { identity: { command: { executable: "npx", args: [{ match: "exact", value: "-y" }, { match: "exact", value: "fs-server@1.0.0" }] } } } },
      marketplaces: { restrict_to_allowed_sources: true },
      plugins: { [CODEX_REFUSE_UNLISTED_PLUGIN]: { mcp_servers: {} } },
    };
    const before = { mcp_servers: expected.mcp_servers, marketplaces: expected.marketplaces };
    expect(compareCodexRequirements(expected, before).problems).toEqual(["no plugin lists `mcp_servers`, so Codex allows every server every plugin brings"]);
    expect(hasDrift(compareCodexRequirements(expected, expected))).toBe(false);
  });
});
