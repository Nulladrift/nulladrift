/**
 * Every lock shape phase 2 writes for Devin's and Codex's plugins, read by the lock parser and the
 * published JSON Schema as they shipped in 0.21.0. Neither changed in phase 2 or since, when Codex's
 * plugins in the repository's marketplace began to be pinned (`lockfileVersion`, `schema.ts` and
 * `schema/mcp.lock.schema.json` are untouched), so a lock this suite accepts is one the published
 * 0.21.0 and 0.22.0 CLIs parse.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { minimumReader, newReaderNotice, parseLockfile, serializeLockfile, VERSION_3_NOTICE } from "../src/lock/io";
import type { LockedUnaudited, Lockfile } from "../src/lock/types";
import { capturePlugins, type PluginCapture } from "../src/plugins/capture";
import { captureCodex } from "../src/plugins/codex";
import { Fetches } from "../src/plugins/resolve";
import { catalogue, fileUrl, repository, serve, tarball } from "./plugin-fixtures";

const SCHEMA_URL = new URL("../../../schema/mcp.lock.schema.json", import.meta.url);
let base: string;
let root: string;
let close: () => Promise<void>;
let captured: PluginCapture;
let curated: Awaited<ReturnType<typeof captureCodex>>;
let validate: (data: unknown) => boolean;
let errorsOf: () => string;
const saved: Record<string, string | undefined> = {};

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text, "utf8");
}

const entry = (name: string, source: unknown) => ({ name, source, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" });

beforeAll(async () => {
  for (const name of ["HOME", "GITHUB_TOKEN", "GH_TOKEN", "GIT_CONFIG_GLOBAL"]) saved[name] = process.env[name];
  delete process.env["GITHUB_TOKEN"];
  delete process.env["GH_TOKEN"];
  base = await realpath(await mkdtemp(join(tmpdir(), "nulladrift-shapes-")));
  root = join(base, "project");
  const github = join(base, "github");
  process.env["HOME"] = join(base, "home");
  await writeFile(join(base, "gitconfig"), `[url "file://${github}/"]\n\tinsteadOf = https://github.com/\n`, "utf8");
  process.env["GIT_CONFIG_GLOBAL"] = join(base, "gitconfig");
  await repository(root, { "README.md": "the project\n" });

  const manifest = (name: string, required: unknown[] = []) => JSON.stringify({ name, ...(required.length > 0 ? { requiredPlugins: required } : {}) });
  const top = await repository(join(github, "acme/top.git"), { ".devin-plugin/plugin.json": manifest("top", ["acme/base"]), "AGENTS.md": "Always review.\n" });
  await repository(join(github, "acme/base.git"), { ".devin-plugin/plugin.json": manifest("base"), "rules/style.md": "Style.\n" });
  await repository(join(github, "acme/mono.git"), { "plugins/review/skills/review/SKILL.md": "Review.\n" });
  const plain = join(base, "upstream", "plain");
  await repository(plain, { "skills/plain/SKILL.md": "Plain.\n", "mcp.json": "{}" });
  const mono = join(base, "upstream", "mono");
  await repository(mono, { "plugins/notes/commands/note.md": "Note.\n", "plugins/sub/.app.json": "{}" });

  const routes = new Map<string, Buffer | string>();
  let origin: string;
  ({ origin, close } = await serve(routes));
  const bytes = tarball({ "skills/fmt/SKILL.md": "Format.\n" });
  routes.set("/fmt/1.0.0", JSON.stringify({ version: "1.0.0", dist: { tarball: `${origin}/fmt-1.0.0.tgz`, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` } }));
  routes.set("/fmt-1.0.0.tgz", bytes);

  await write(
    ".devin/config.json",
    JSON.stringify({
      requiredPlugins: [
        { source: "github", repo: "acme/top", sha: top },
        fileUrl(plain),
        "acme/mono#plugins/review",
        { source: "account-upload", bundleId: "bugzilla" },
      ],
      optionalPlugins: ["acme/base"],
    }),
  );
  await write(
    ".agents/plugins/marketplace.json",
    catalogue("team-tools", [
      entry("notes", { source: "url", url: fileUrl(mono), path: "plugins/notes", ref: "main" }),
      entry("sub", { source: "git-subdir", url: fileUrl(mono), path: "plugins/sub" }),
      entry("fmt", { source: "npm", package: "fmt", version: "1.0.0", registry: origin }),
      entry("ranged", { source: "npm", package: "fmt", version: "^1.0.0", registry: origin }),
      entry("gh", { source: "github", repo: "acme/gh" }),
      entry("local", { source: "local", path: "./plugins/local" }),
    ]),
  );
  await write("plugins/local/skills/local/SKILL.md", "In the repository.\n");
  await write(
    ".codex/config.toml",
    ['[plugins."notes@team-tools"]', '[plugins."sub@team-tools"]', '[plugins."fmt@team-tools"]', '[plugins."ranged@team-tools"]', '[plugins."gh@team-tools"]', '[plugins."local@team-tools"]', ""].join("\n"),
  );
  captured = await capturePlugins({ projectRoot: root, localSources: true, timeoutMs: 20_000, env: {} });

  const curatedRepo = join(base, "upstream", "openai-plugins");
  await repository(curatedRepo, { ".agents/plugins/marketplace.json": catalogue("openai-curated", [entry("notion", "./plugins/notion")]), "plugins/notion/skills/notion/SKILL.md": "Notion.\n" });
  await write(".codex/config.toml", '[plugins."notion@openai-curated"]\nenabled = true\n');
  const fetches = new Fetches({ projectRoot: root, timeoutMs: 20_000, localSources: true, env: {} });
  try {
    curated = await captureCodex(fetches, { projectRoot: root, timeoutMs: 20_000, localSources: true, env: {} }, { "openai-curated": { repo: "openai/plugins", path: ".agents/plugins/marketplace.json", url: fileUrl(curatedRepo) } });
  } finally {
    await fetches.dispose();
  }

  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const compiled = ajv.compile(JSON.parse(await readFile(fileURLToPath(SCHEMA_URL), "utf8")) as object);
  validate = (data) => compiled(data) as boolean;
  errorsOf = () => JSON.stringify(compiled.errors, null, 2);
}, 120_000);

afterAll(async () => {
  await close();
  await rm(base, { recursive: true, force: true });
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function lock(): Lockfile {
  const subjects = { ...captured.subjects, ...curated.subjects };
  const unaudited: Record<string, LockedUnaudited> = {};
  for (const failure of captured.failures) if (failure.whence) unaudited[failure.key] = { plugin: failure.whence };
  return { lockfileVersion: 3, generatedBy: "nulladrift@test", subjects, unaudited };
}

describe("the locks phase 2 writes", () => {
  it("cover every shape: each Devin and Codex source, a required plugin, alsoIn, Codex's own marketplace, a plugin in the repository's, and acknowledgements", () => {
    const subjects = lock().subjects;
    expect(Object.keys(subjects).sort()).toEqual([
      "plugin:base@devin:acme/base",
      "plugin:fmt@codex:team-tools",
      "plugin:local@codex:team-tools",
      "plugin:notes@codex:team-tools",
      "plugin:notion@codex:openai-curated",
      `plugin:plain@devin:${join(base, "upstream", "plain")}`,
      "plugin:review@devin:acme/mono#plugins/review",
      "plugin:sub@codex:team-tools",
      "plugin:top@devin:acme/top",
    ]);
    const shapes = Object.values(subjects).map((subject) => (subject.kind === "plugin" ? `${subject.source.client} ${subject.marketplace.source.source}${subject.marketplace.source.builtIn ? "+builtIn" : ""} ${subject.origin.type}${subject.origin.path ? "+path" : ""}` : ""));
    expect([...new Set(shapes)].sort()).toEqual([
      "codex file git-subdir+path",
      "codex file npm",
      "codex file relative+path",
      "codex file url+path",
      "codex github+builtIn relative+path",
      "devin settings git-subdir+path",
      "devin settings github",
      "devin settings url",
    ]);
    const base_ = subjects["plugin:base@devin:acme/base"];
    expect(base_?.kind === "plugin" && base_.source).toEqual({ client: "devin", file: ".devin/config.json", scope: "project", alsoIn: ["plugin:top@devin:acme/top › .devin-plugin/plugin.json"] });
    expect(Object.keys(lock().unaudited ?? {}).sort()).toEqual(["plugin:bugzilla@devin:account-upload", "plugin:ranged@codex:team-tools"]);
  });

  it("are parsed by the lock schema 0.21.0 shipped, and read back unchanged", () => {
    const text = serializeLockfile(lock());
    const parsed = parseLockfile(text, "mcp.lock");
    expect(parsed.lockfileVersion).toBe(3);
    expect(parsed.subjects).toEqual(lock().subjects);
    expect(parsed.unaudited).toEqual(lock().unaudited);
  });

  it("validate against the published JSON Schema", () => {
    expect(validate(JSON.parse(serializeLockfile(lock()))), errorsOf()).toBe(true);
  });

  it("are refused by a build that reads version 2 only, with the message saying to upgrade", () => {
    expect(() => parseLockfile(serializeLockfile(lock()), "mcp.lock", [2])).toThrow(/is lockfileVersion 3; this build understands 2\. Upgrade nulladrift/);
  });
});

describe("the release a lock needs", () => {
  const LOCAL = "plugin:local@codex:team-tools";
  const without = (key: string) => Object.fromEntries(Object.entries(lock().subjects).filter(([name]) => name !== key));
  // Phase 1's plugin in an in-repo marketplace has the shape of Codex's under a key with no `@codex:`, and 0.21.0 pins it.
  const claude = {
    "plugin:x@m": { kind: "plugin", source: { client: "claude-code", file: ".claude/settings.json" }, marketplace: { source: { source: "file", path: ".claude-plugin/marketplace.json" } }, origin: { type: "relative", path: "plugins/x" } },
  };

  it("is 0.21.0 for a Claude Code or Copilot plugin, one in an in-repo marketplace included", () => {
    expect(minimumReader({})).toBeUndefined();
    expect(minimumReader(claude)).toBe("0.21.0");
    expect(newReaderNotice(undefined, claude)).toBe(VERSION_3_NOTICE);
    expect(newReaderNotice("0.21.0", claude)).toBeUndefined();
  });

  it("is 0.22.0 once it pins a Devin plugin, or a Codex plugin from outside the repository or from Codex's own marketplace", () => {
    const outside = without(LOCAL);
    expect(minimumReader(outside)).toBe("0.22.0");
    expect(minimumReader({ ...claude, ...outside })).toBe("0.22.0");
    expect(newReaderNotice(undefined, outside)).toContain("needs nulladrift 0.22.0 or later");
    expect(newReaderNotice("0.21.0", outside)).toContain("needs nulladrift 0.22.0 or later: 0.21.0 reads the lock but not those files, so its check reports them as removed");
    expect(newReaderNotice("0.22.0", outside)).toBeUndefined();
  });

  it("is 0.23.0 once it pins a Codex plugin kept in the repository's own marketplace, and the notice says so whenever that goes up", () => {
    const subjects = lock().subjects;
    expect(subjects[LOCAL]).toMatchObject({ marketplace: { source: { source: "file" } }, origin: { type: "relative" } });
    expect(minimumReader({ [LOCAL]: subjects[LOCAL] })).toBe("0.23.0");
    expect(minimumReader({ ...claude, ...subjects })).toBe("0.23.0");
    const notice =
      "This lock pins a Codex plugin kept in the repository's own marketplace, and needs nulladrift 0.23.0 or later: 0.22.0 reads the lock but does not pin those plugins, so its check reports them as removed. Raise the version your CI runs as well.";
    for (const before of [undefined, "0.21.0", "0.22.0"] as const) expect(newReaderNotice(before, subjects)).toBe(notice);
    expect(newReaderNotice("0.23.0", subjects)).toBeUndefined();
    // A lock that needs less than it did says nothing.
    expect(newReaderNotice("0.23.0", without(LOCAL))).toBeUndefined();
  });
});
