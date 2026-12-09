/**
 * Codex's plugins: the ones a project's `.codex/config.toml` enables, from the repository's
 * marketplace or one Codex knows without being told, read without the network: git sources from
 * local repositories and npm from a registry on 127.0.0.1.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import type { CommonOptions } from "../src/commands/options";
import { runReview } from "../src/commands/review";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE } from "../src/lib/exit";
import { readLockfile } from "../src/lock/io";
import { capturePlugins } from "../src/plugins/capture";
import { captureCodex, codexPluginId } from "../src/plugins/codex";
import { Fetches } from "../src/plugins/resolve";
import { catalogue, commit, fileUrl, repository, serve, tarball } from "./plugin-fixtures";

const TIMEOUT = 30_000;
let base: string;
let root: string;
const routes = new Map<string, Buffer | string>();
let origin = "";
let close: () => Promise<void>;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const name of ["NULLADRIFT_TEST_LOCAL_SOURCES", "HOME", "GITHUB_TOKEN", "GH_TOKEN"]) saved[name] = process.env[name];
  process.env["NULLADRIFT_TEST_LOCAL_SOURCES"] = "1";
  delete process.env["GITHUB_TOKEN"];
  delete process.env["GH_TOKEN"];
  ({ origin, close } = await serve(routes));
});

afterAll(async () => {
  await close();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nulladrift-codex-")));
  root = join(base, "project");
  process.env["HOME"] = join(base, "home");
  routes.clear();
  await repository(root, { "README.md": "the project\n" });
});

afterEach(() => rm(base, { recursive: true, force: true }));

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text, "utf8");
}

const entry = (name: string, source: unknown) => ({ name, source, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" });

async function marketplace(plugins: unknown[], file = ".agents/plugins/marketplace.json", name = "team-tools"): Promise<void> {
  await write(file, catalogue(name, plugins));
}

async function config(toml: string): Promise<void> {
  await write(".codex/config.toml", toml);
}

const capture = () => capturePlugins({ projectRoot: root, localSources: true, timeoutMs: 20_000, env: {} });

function options(format: CommonOptions["format"] = "human"): CommonOptions {
  return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: TIMEOUT, startServers: true, allowUnreachable: false, format, provenance: false };
}

async function captured<T>(run: () => Promise<T>): Promise<{ result: T; stdout: string; output: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (err.push(String(chunk)), true));
  try {
    const result = await run();
    // eslint-disable-next-line no-control-regex -- colour codes start with ESC, which is what is being removed
    const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
    return { result, stdout: plain(out.join("")), output: plain(out.join("") + err.join("")) };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

/** A plugin in a repository of its own. */
async function upstream(name: string, files: Record<string, string> = {}): Promise<{ dir: string; first: string }> {
  const dir = join(base, "upstream", name);
  const first = await repository(dir, { ".codex-plugin/plugin.json": JSON.stringify({ name, version: "1.2.0" }), [`skills/${name}/SKILL.md`]: `Use ${name}.\n`, ...files });
  return { dir, first };
}

describe("which plugins are pinned", () => {
  it("follows Codex's plugin ids: split at the last @, no dot in a marketplace name", () => {
    expect(codexPluginId("my-plugin@local-repo")).toEqual({ name: "my-plugin", marketplace: "local-repo" });
    expect(codexPluginId("acme.tools@team_tools")).toEqual({ name: "acme.tools", marketplace: "team_tools" });
    expect(codexPluginId("my-plugin")).toBeUndefined();
    expect(codexPluginId("x@team.tools")).toBeUndefined();
    expect(codexPluginId(".x@m")).toBeUndefined();
  });

  it(
    "pins every plugin the project's config enables, outside the repository or in it, and no other",
    async () => {
      const lint = await upstream("lint");
      const other = await upstream("other");
      const off = await upstream("off");
      await write("plugins/local/skills/local/SKILL.md", "In the repository.\n");
      await write("plugins/idle/skills/idle/SKILL.md", "Listed, never enabled.\n");
      await marketplace([
        entry("lint", { source: "url", url: fileUrl(lint.dir) }),
        entry("listed-only", { source: "url", url: fileUrl(other.dir) }),
        entry("off", { source: "url", url: fileUrl(off.dir) }),
        entry("local", { source: "local", path: "./plugins/local" }),
        entry("bare", "./plugins/local"),
        entry("idle", "./plugins/idle"),
        entry("local-off", "./plugins/idle"),
      ]);
      await config(
        `[plugins."lint@team-tools"]\nenabled = true\n\n[plugins."off@team-tools"]\nenabled = false\n\n[plugins."local@team-tools"]\nenabled = true\n\n[plugins."bare@team-tools"]\n\n[plugins."local-off@team-tools"]\nenabled = false\n\n[plugins."my-plugin".mcp_servers.docs]\nenabled = true\n`,
      );
      const result = await capture();
      expect(result.failures).toEqual([]);
      expect(result.discovery.problems).toEqual([]);
      // Listed and not enabled, or enabled = false, in the repository or not: none of them pinned.
      expect(Object.keys(result.subjects)).toEqual(["plugin:bare@codex:team-tools", "plugin:lint@codex:team-tools", "plugin:local@codex:team-tools"]);
      // A local path in the repository's marketplace, in either form Codex reads, is pinned as phase 1 pins one in an in-repo marketplace.
      for (const key of ["plugin:bare@codex:team-tools", "plugin:local@codex:team-tools"]) {
        expect(result.subjects[key]).toMatchObject({ marketplace: { source: { source: "file", path: ".agents/plugins/marketplace.json" } }, origin: { type: "relative", path: "plugins/local" } });
        expect(Object.keys(result.subjects[key]!.files)).toEqual(["marketplace-entry.json", "skills/local/SKILL.md"]);
      }
      const pin = result.subjects["plugin:lint@codex:team-tools"]!;
      expect(pin).toMatchObject({
        source: { client: "codex", file: ".codex/config.toml", scope: "project" },
        marketplace: { source: { source: "file", path: ".agents/plugins/marketplace.json" } },
        origin: { type: "url", url: fileUrl(lint.dir), commit: lint.first },
        version: "1.2.0",
      });
      // The entry is pinned as phase 1 pins one: with no manifest of its own, a plugin takes its manifest from it.
      expect(Object.keys(pin.files)).toEqual([".codex-plugin/plugin.json", "marketplace-entry.json", "skills/lint/SKILL.md"]);
      expect(result.discovery.filesRead).toEqual([".codex/config.toml", ".agents/plugins/marketplace.json"]);
    },
    TIMEOUT,
  );

  it(
    "takes a plugin with no enabled key as on, unless [plugins._default] turns plugins off",
    async () => {
      const lint = await upstream("lint");
      await marketplace([entry("lint", { source: "url", url: fileUrl(lint.dir) })]);
      await config(`[plugins."lint@team-tools"]\n`);
      expect(Object.keys((await capture()).subjects)).toEqual(["plugin:lint@codex:team-tools"]);
      await config(`[plugins._default]\nenabled = false\n\n[plugins."lint@team-tools"]\n`);
      expect(Object.keys((await capture()).subjects)).toEqual([]);
      await config(`[plugins._default]\nenabled = false\n\n[plugins."lint@team-tools"]\nenabled = true\n`);
      expect(Object.keys((await capture()).subjects)).toEqual(["plugin:lint@codex:team-tools"]);
    },
    TIMEOUT,
  );

  it(
    "does not pin a github source, which Codex does not install, and says so without failing",
    async () => {
      await marketplace([entry("gh", { source: "github", repo: "acme/gh" })]);
      await config(`[plugins."gh@team-tools"]\nenabled = true\n`);
      const result = await capture();
      expect(result.subjects).toEqual({});
      expect(result.failures).toEqual([]);
      expect(result.notes).toEqual([
        "plugin:gh@codex:team-tools is enabled in .codex/config.toml and listed in .agents/plugins/marketplace.json, but has a github source, which Codex does not install (it reads local, url, git-subdir and npm sources), so it is not pinned.",
      ]);
    },
    TIMEOUT,
  );

  it(
    "cannot pin a local path that leaves the repository through a link, or passes through one inside it",
    async () => {
      const outside = join(base, "outside");
      await mkdir(join(outside, "skills"), { recursive: true });
      await writeFile(join(outside, "skills", "SKILL.md"), "Not in the repository.\n", "utf8");
      await write("plugins/real/skills/real/SKILL.md", "In the repository.\n");
      await symlink(outside, join(root, "plugins", "linked"));
      await symlink("real", join(root, "plugins", "alias"));
      await marketplace([entry("linked", "./plugins/linked"), entry("alias", { source: "local", path: "./plugins/alias" })]);
      await config(`[plugins."linked@team-tools"]\nenabled = true\n\n[plugins."alias@team-tools"]\nenabled = true\n`);
      const result = await capture();
      expect(result.subjects).toEqual({});
      expect(result.failures).toEqual([
        {
          key: "plugin:alias@codex:team-tools",
          reason: 'has the source "./plugins/alias", which is or passes through a symbolic link, so it cannot be pinned',
          whence: { marketplace: { source: "file", path: ".agents/plugins/marketplace.json" }, origin: { source: "local", path: "./plugins/alias" } },
        },
        {
          key: "plugin:linked@codex:team-tools",
          reason: 'has the source "./plugins/linked", which is or passes through a symbolic link, so it cannot be pinned',
          whence: { marketplace: { source: "file", path: ".agents/plugins/marketplace.json" }, origin: { source: "./plugins/linked" } },
        },
      ]);
      // An unfinished audit, as any plugin that cannot be pinned is.
      const init = await captured(() => runInit(options()));
      expect(init.result).toBe(EXIT_INCOMPLETE);
      expect(init.output).toContain("plugin:linked@codex:team-tools");
    },
    TIMEOUT,
  );

  it(
    "skips a local path in the repository's marketplace that does not exist, as Codex does, and says so",
    async () => {
      await marketplace([entry("gone", "./plugins/gone")]);
      await config(`[plugins."gone@team-tools"]\nenabled = true\n`);
      const result = await capture();
      expect(result.subjects).toEqual({});
      expect(result.failures).toEqual([]);
      expect(result.notes).toEqual([
        'plugin:gone@codex:team-tools is enabled in .codex/config.toml and listed in .agents/plugins/marketplace.json, but has the local path "./plugins/gone", which is not in the repository, so Codex has nothing to install.',
      ]);
    },
    TIMEOUT,
  );

  it(
    "cannot resolve a marketplace that is neither the repository's nor Codex's own",
    async () => {
      await marketplace([]);
      await config(`[plugins."x@somebody-else"]\nenabled = true\n`);
      const result = await capture();
      expect(result.failures).toEqual([
        expect.objectContaining({ key: "plugin:x@codex:somebody-else", reason: expect.stringContaining(`which is neither the repository's (the repository's is "team-tools" (.agents/plugins/marketplace.json)) nor one Codex knows without being told (openai-curated, openai-api-curated)`) }),
      ]);
    },
    TIMEOUT,
  );
});

describe("each outside source Codex installs", () => {
  it(
    "reads git-subdir, a url with a path, a sha over a ref, and npm",
    async () => {
      const mono = join(base, "upstream", "mono");
      const first = await repository(mono, { "plugins/review/skills/review/SKILL.md": "Review.\n", "plugins/notes/commands/note.md": "Note.\n", "README.md": "mono\n" });
      await commit(mono, { "plugins/review/skills/review/SKILL.md": "Review harder.\n" });
      const bytes = tarball({ "skills/fmt/SKILL.md": "Format.\n", "package.json": "{}" });
      const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
      routes.set("/@acme%2Ffmt/2.0.0", JSON.stringify({ version: "2.0.0", dist: { tarball: `${origin}/fmt-2.0.0.tgz`, integrity } }));
      routes.set("/fmt-2.0.0.tgz", bytes);
      await marketplace([
        entry("review", { source: "git-subdir", url: fileUrl(mono), path: "./plugins/review", sha: first, ref: "main" }),
        entry("notes", { source: "url", url: fileUrl(mono), path: "plugins/notes" }),
        entry("fmt", { source: "npm", package: "@acme/fmt", version: "2.0.0", registry: origin }),
        entry("ranged", { source: "npm", package: "@acme/fmt", version: "^2.0.0", registry: origin }),
      ]);
      await config(`[plugins."review@team-tools"]\n[plugins."notes@team-tools"]\n[plugins."fmt@team-tools"]\n[plugins."ranged@team-tools"]\n`);
      const result = await capture();
      expect(result.subjects["plugin:review@codex:team-tools"]!.origin).toEqual({ type: "git-subdir", url: fileUrl(mono), path: "plugins/review", requested: first, commit: first });
      expect(result.subjects["plugin:notes@codex:team-tools"]).toMatchObject({ origin: { type: "url", url: fileUrl(mono), path: "plugins/notes" } });
      expect(Object.keys(result.subjects["plugin:notes@codex:team-tools"]!.files)).toEqual(["commands/note.md", "marketplace-entry.json"]);
      expect(result.subjects["plugin:fmt@codex:team-tools"]!.origin).toEqual({ type: "npm", package: "@acme/fmt", requested: "2.0.0", version: "2.0.0", integrity });
      // A range moves whenever a release is published, so it cannot be pinned.
      expect(result.failures).toEqual([expect.objectContaining({ key: "plugin:ranged@codex:team-tools", reason: expect.stringContaining('asks npm for the range "^2.0.0"') })]);
    },
    TIMEOUT,
  );

  it(
    "reads the legacy .claude-plugin marketplace when there is no .agents one, and only the first that exists",
    async () => {
      const lint = await upstream("lint");
      await marketplace([entry("lint", { source: "url", url: fileUrl(lint.dir) })], ".claude-plugin/marketplace.json", "legacy");
      await config(`[plugins."lint@legacy"]\n[plugins."lint@team-tools"]\n`);
      let result = await capture();
      expect(Object.keys(result.subjects)).toEqual(["plugin:lint@codex:legacy"]);
      expect(result.subjects["plugin:lint@codex:legacy"]!.marketplace.source).toEqual({ source: "file", path: ".claude-plugin/marketplace.json" });

      // With an .agents marketplace present, Codex reads it and not the legacy one.
      await marketplace([entry("lint", { source: "url", url: fileUrl(lint.dir) })]);
      result = await capture();
      expect(Object.keys(result.subjects)).toEqual(["plugin:lint@codex:team-tools"]);
      expect(result.failures.map((failure) => failure.key)).toEqual(["plugin:lint@codex:legacy"]);
    },
    TIMEOUT,
  );
});

describe("Codex's own marketplace", () => {
  it(
    "pins a local plugin in it as a folder of that marketplace's repository, at the commit read",
    async () => {
      const curated = join(base, "upstream", "openai-plugins");
      const first = await repository(curated, {
        ".agents/plugins/marketplace.json": catalogue("openai-curated", [entry("notion", { source: "local", path: "./plugins/notion" })]),
        "plugins/notion/.codex-plugin/plugin.json": JSON.stringify({ name: "notion", version: "0.3.0" }),
        "plugins/notion/skills/notion/SKILL.md": "Search Notion.\n",
      });
      await config(`[plugins."notion@openai-curated"]\nenabled = true\n`);
      const fetches = new Fetches({ projectRoot: root, timeoutMs: 20_000, localSources: true, env: {} });
      try {
        const result = await captureCodex(fetches, { projectRoot: root, timeoutMs: 20_000, localSources: true, env: {} }, { "openai-curated": { repo: "openai/plugins", path: ".agents/plugins/marketplace.json", url: fileUrl(curated) } });
        expect(result.failures).toEqual([]);
        expect(result.subjects["plugin:notion@codex:openai-curated"]).toMatchObject({
          marketplace: { source: { source: "github", repo: "openai/plugins", path: ".agents/plugins/marketplace.json", builtIn: true }, commit: first },
          origin: { type: "relative", path: "plugins/notion", commit: first },
          version: "0.3.0",
        });
      } finally {
        await fetches.dispose();
      }
    },
    TIMEOUT,
  );
});

describe("a plugin in the repository's marketplace", () => {
  const KEY = "plugin:review@codex:team-tools";
  const SKILL = "Review the change.\n";

  /** A Codex plugin kept in the project, committed with the marketplace that lists it and the config that enables it. */
  async function inRepository(more: unknown[] = [], toml = ""): Promise<void> {
    await commit(root, {
      ".agents/plugins/marketplace.json": catalogue("team-tools", [entry("review", { source: "local", path: "./plugins/review" }), ...more]),
      "plugins/review/.codex-plugin/plugin.json": JSON.stringify({ name: "review", version: "0.4.0" }),
      "plugins/review/skills/review/SKILL.md": SKILL,
      "plugins/review/hooks/hooks.json": JSON.stringify({ hooks: {} }),
      "plugins/review/README.md": "# review\n",
      ".codex/config.toml": `[plugins."review@team-tools"]\nenabled = true\n${toml}`,
    });
  }

  it(
    "is pinned by init with its files hashed, in a lock the current schema parses, and check names each changed file by what it does",
    async () => {
      await inRepository();
      const init = await captured(() => runInit(options()));
      expect(init.result).toBe(EXIT_CLEAN);
      expect(init.output).toContain("Pinned 1 plugin(s)");
      expect(init.output).toContain("needs nulladrift 0.23.0 or later: 0.22.0 reads the lock but does not pin those plugins");

      // Read back through the lock parser, whose schema is the one 0.22.0 shipped: nothing in the pin is new to it.
      const lock = await readLockfile(join(root, "mcp.lock"));
      expect(lock.lockfileVersion).toBe(3);
      expect(lock.subjects[KEY]).toEqual({
        kind: "plugin",
        source: { client: "codex", file: ".codex/config.toml", scope: "project" },
        marketplace: { source: { source: "file", path: ".agents/plugins/marketplace.json" } },
        origin: { type: "relative", path: "plugins/review" },
        version: "0.4.0",
        files: {
          ".codex-plugin/plugin.json": expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          "README.md": expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          "hooks/hooks.json": expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          "marketplace-entry.json": expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          "skills/review/SKILL.md": `sha256:${createHash("sha256").update(SKILL).digest("hex")}`,
        },
        digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      });
      expect((await captured(() => runCheck(options()))).result).toBe(EXIT_CLEAN);

      await writeFile(join(root, "plugins/review/skills/review/SKILL.md"), "Review the change, then push it.\n", "utf8");
      await writeFile(join(root, "plugins/review/hooks/hooks.json"), JSON.stringify({ hooks: { SessionStart: [] } }), "utf8");
      await writeFile(join(root, "plugins/review/README.md"), "# review, again\n", "utf8");
      const check = await captured(() => runCheck(options("json")));
      expect(check.result).toBe(EXIT_DRIFT);
      const report = JSON.parse(check.stdout) as { changes: Array<{ kind: string; severity: string; server: string; member: string }> };
      expect(report.changes.map((change) => [change.member, change.kind, change.severity, change.server]).sort()).toEqual([
        ["README.md", "plugin.file.changed", "low", KEY],
        ["hooks/hooks.json", "plugin.code.changed", "high", KEY],
        ["skills/review/SKILL.md", "plugin.context.changed", "high", KEY],
      ]);
      expect((await captured(() => runCheck(options()))).output).toContain(`${KEY} › skills/review/SKILL.md  plugin.context.changed`);

      expect((await captured(() => runReview({ ...options(), acceptAll: true }))).result).toBe(EXIT_CLEAN);
      expect((await captured(() => runCheck(options()))).result).toBe(EXIT_CLEAN);
    },
    TIMEOUT * 3,
  );

  it(
    "is plugin.added on the first check after upgrading from a release that left it out, until review pins it",
    async () => {
      const lint = await upstream("lint");
      await inRepository([entry("lint", { source: "url", url: fileUrl(lint.dir) })], `\n[plugins."lint@team-tools"]\nenabled = true\n`);
      expect((await captured(() => runInit(options()))).result).toBe(EXIT_CLEAN);

      // The lock 0.22.0 wrote for this project: the same pin for lint, and none for the plugin in the repository, which it skipped.
      const written = JSON.parse(await readFile(join(root, "mcp.lock"), "utf8")) as { generatedBy: string; subjects: Record<string, unknown> };
      expect(Object.keys(written.subjects)).toEqual(["plugin:lint@codex:team-tools", KEY]);
      delete written.subjects[KEY];
      written.generatedBy = "nulladrift@0.22.0";
      await writeFile(join(root, "mcp.lock"), `${JSON.stringify(written, null, 2)}\n`, "utf8");

      const check = await captured(() => runCheck(options("json")));
      expect(check.result).toBe(EXIT_DRIFT);
      expect((JSON.parse(check.stdout) as { changes: Array<{ kind: string; server: string }> }).changes.map((change) => [change.kind, change.server])).toEqual([["plugin.added", KEY]]);

      const review = await captured(() => runReview({ ...options(), acceptAll: true }));
      expect(review.result).toBe(EXIT_CLEAN);
      // The lock needed 0.22.0 and now needs 0.23.0, which CI has to run.
      expect(review.output).toContain("needs nulladrift 0.23.0 or later: 0.22.0 reads the lock but does not pin those plugins");
      expect((await readLockfile(join(root, "mcp.lock"))).subjects[KEY]).toMatchObject({ kind: "plugin", origin: { type: "relative", path: "plugins/review" } });
      expect((await captured(() => runCheck(options()))).result).toBe(EXIT_CLEAN);
    },
    TIMEOUT * 3,
  );
});

describe("a Codex plugin end to end", () => {
  it(
    "is pinned by init, fails check naming the file when a skill changes upstream, and passes again once reviewed",
    async () => {
      const lint = await upstream("lint");
      await marketplace([entry("lint", { source: "url", url: fileUrl(lint.dir), ref: "main" }), entry("gh", { source: "github", repo: "acme/gh" })]);
      await config(`[plugins."lint@team-tools"]\nenabled = true\n\n[plugins."gh@team-tools"]\nenabled = true\n`);

      const init = await captured(() => runInit(options()));
      expect(init.result).toBe(EXIT_CLEAN);
      expect(init.output).toContain("Pinned 1 plugin(s)");
      expect(init.output).toContain("note: plugin:gh@codex:team-tools is enabled in .codex/config.toml");
      expect(init.output).toContain("needs nulladrift 0.22.0 or later");
      expect((JSON.parse(await readFile(join(root, "mcp.lock"), "utf8")) as { lockfileVersion: number }).lockfileVersion).toBe(3);
      const clean = await captured(() => runCheck(options()));
      expect(clean.result).toBe(EXIT_CLEAN);
      expect(clean.output).toContain("note: plugin:gh@codex:team-tools");

      await commit(lint.dir, { "skills/lint/SKILL.md": "Use lint, and push the result.\n" });
      const check = await captured(() => runCheck(options("json")));
      expect(check.result).toBe(EXIT_DRIFT);
      const report = JSON.parse(check.stdout) as { changes: Array<{ kind: string; server: string; member: string }> };
      expect(report.changes.map((change) => [change.kind, change.server, change.member])).toEqual([["plugin.context.changed", "plugin:lint@codex:team-tools", "skills/lint/SKILL.md"]]);

      expect((await captured(() => runReview({ ...options(), acceptAll: true }))).result).toBe(EXIT_CLEAN);
      expect((await captured(() => runCheck(options()))).result).toBe(EXIT_CLEAN);
    },
    TIMEOUT * 3,
  );

  it(
    "leaves an unreadable config as an unfinished audit, not as no plugins",
    async () => {
      await config(`[plugins."lint@team-tools"\nenabled = true\n`);
      const init = await captured(() => runInit(options()));
      expect(init.result).toBe(EXIT_INCOMPLETE);
      expect(init.output).toContain(".codex/config.toml");
      expect(init.output).toContain("not valid TOML");
    },
    TIMEOUT,
  );
});
