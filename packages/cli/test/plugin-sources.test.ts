/**
 * Every source a plugin or its marketplace can name, read without the network: a marketplace file
 * from a URL, an npm tarball and a zip archive from a server on 127.0.0.1, and the limits and refusals
 * the fetch layer holds to whatever a marketplace says.
 */
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tarballEntries, zipEntries } from "../src/plugins/archives";
import { loadFiles, listTree, scratchRepository, fetchCommit } from "../src/plugins/git";
import { download, forbiddenAddress } from "../src/plugins/http";
import { capturePlugins } from "../src/plugins/capture";
import { gitRemote, recordedGitUrl } from "../src/plugins/resolve";
import { discoverPlugins } from "../src/plugins/settings";
import { hashTree, insidePath, MAX_PLUGIN_BYTES, TreeError } from "../src/plugins/tree";
import { catalogue, fileUrl, repository, serve, settings, tarball, zip } from "./plugin-fixtures";

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const routes = new Map<string, Buffer | string>();
let origin = "";
let close: () => Promise<void>;
let base: string;
let root: string;

beforeAll(async () => {
  ({ origin, close } = await serve(routes));
});
afterAll(() => close());
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nulladrift-sources-")));
  root = join(base, "project");
  await repository(root, { "README.md": "x\n" });
  routes.clear();
});
afterEach(() => rm(base, { recursive: true, force: true }));

const capture = () => capturePlugins({ projectRoot: root, localSources: true, timeoutMs: 20_000, env: {} });

async function urlMarketplace(plugins: unknown[]): Promise<void> {
  routes.set("/marketplace.json", catalogue("acme-tools", plugins));
  await settings(root, { extraKnownMarketplaces: { "acme-tools": { source: { source: "url", url: `${origin}/marketplace.json?token=abc`, headers: { Authorization: "Bearer secret" } } } }, enabledPlugins: { "formatter@acme-tools": true } });
}

describe("a marketplace fetched from a URL", () => {
  it("records the URL without its query and the header names without their values", async () => {
    routes.set("/formatter.zip", zip({ "skills/format/SKILL.md": "Format.\n" }));
    await urlMarketplace([{ name: "formatter", source: { source: "archive", url: `${origin}/formatter.zip` } }]);
    const result = await capture();
    expect(result.failures).toEqual([]);
    const pin = result.subjects["plugin:formatter@acme-tools"]!;
    expect(pin.marketplace).toEqual({ source: { source: "url", url: `${origin}/marketplace.json`, headerKeys: ["Authorization"] } });
    expect(JSON.stringify(pin)).not.toContain("secret");
  });

  it("cannot resolve a relative plugin source, in any client", async () => {
    await urlMarketplace([{ name: "formatter", source: "./formatter" }]);
    const { failures } = await capture();
    expect(failures[0]?.reason).toContain("a single file fetched from a URL, so a relative path in it resolves nowhere");
  });
});

describe("an archive source", () => {
  it("is unpacked in memory, with its single top folder taken off, and pinned by its sha256", async () => {
    const bytes = zip({ "skills/format/SKILL.md": "Format.\n", ".claude-plugin/plugin.json": JSON.stringify({ name: "formatter", version: "3.1.0" }) });
    routes.set("/formatter.zip", bytes);
    await urlMarketplace([{ name: "formatter", source: { source: "archive", url: `${origin}/formatter.zip`, sha256: sha256(bytes).toUpperCase() } }]);
    const pin = (await capture()).subjects["plugin:formatter@acme-tools"]!;
    expect(Object.keys(pin.files)).toEqual([".claude-plugin/plugin.json", "marketplace-entry.json", "skills/format/SKILL.md"]);
    expect(pin.origin).toEqual({ type: "archive", url: `${origin}/formatter.zip`, sha256: `sha256:${sha256(bytes)}` });
    expect(pin.version).toBe("3.1.0");
  });

  it("is refused when it does not match the sha256 its entry pins", async () => {
    routes.set("/formatter.zip", zip({ "commands/go.md": "go\n" }));
    await urlMarketplace([{ name: "formatter", source: { source: "archive", url: `${origin}/formatter.zip`, sha256: "0".repeat(64) } }]);
    const { failures } = await capture();
    expect(failures[0]?.reason).toContain("is not the one its marketplace entry pins");
  });
});

describe("an npm source", () => {
  function publish(version: string, files: Record<string, string>): void {
    const bytes = tarball(files);
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    routes.set(`/@acme%2Fformatter/${version}`, JSON.stringify({ version, dist: { tarball: `${origin}/formatter-${version}.tgz`, integrity } }));
    routes.set(`/@acme%2Fformatter/latest`, JSON.stringify({ version, dist: { tarball: `${origin}/formatter-${version}.tgz`, integrity } }));
    routes.set(`/formatter-${version}.tgz`, bytes);
  }

  it("reads the registry's tarball for the exact version and checks it against dist.integrity", async () => {
    publish("2.0.0", { "agents/reviewer.md": "Review.\n", "package.json": "{}" });
    await urlMarketplace([{ name: "formatter", source: { source: "npm", package: "@acme/formatter", version: "2.0.0", registry: origin } }]);
    const pin = (await capture()).subjects["plugin:formatter@acme-tools"]!;
    expect(Object.keys(pin.files)).toEqual(["agents/reviewer.md", "marketplace-entry.json", "package.json"]);
    expect(pin.origin).toMatchObject({ type: "npm", package: "@acme/formatter", requested: "2.0.0", version: "2.0.0" });
    expect(pin.origin.integrity).toMatch(/^sha512-/);
  });

  it("refuses a tarball that does not match its integrity", async () => {
    publish("2.0.0", { "agents/reviewer.md": "Review.\n" });
    routes.set("/formatter-2.0.0.tgz", tarball({ "agents/reviewer.md": "Something else.\n" }));
    await urlMarketplace([{ name: "formatter", source: { source: "npm", package: "@acme/formatter", version: "2.0.0", registry: origin } }]);
    expect((await capture()).failures[0]?.reason).toContain("does not match the integrity the registry states");
  });

  it("cannot pin a range, which moves on its own", async () => {
    await urlMarketplace([{ name: "formatter", source: { source: "npm", package: "@acme/formatter", version: "^2.0.0", registry: origin } }]);
    expect((await capture()).failures[0]?.reason).toContain('asks npm for the range "^2.0.0"');
  });
});

describe("the settings files read", () => {
  it("are the project's two committed files, and never settings.local.json", async () => {
    await settings(root, { enabledPlugins: { "a@m": true, "off@m": false } });
    await settings(root, { additionalMarketplaces: { m: { source: { source: "github", repo: "acme/m" } } }, enabledPlugins: { "b@m": true } }, ".github/copilot/settings.json");
    await settings(root, { enabledPlugins: { "local@m": true } }, ".claude/settings.local.json");
    const discovery = await discoverPlugins(root);
    expect(discovery.enabled.map((plugin) => [plugin.key, plugin.client])).toEqual([
      ["plugin:a@m", "claude-code"],
      ["plugin:b@m", "copilot"],
    ]);
    expect(discovery.marketplaces.get("m")?.file).toBe(".github/copilot/settings.json");
    expect(discovery.filesRead).toEqual([".claude/settings.json", ".github/copilot/settings.json"]);
  });

  it("report a file that exists and does not parse, rather than reading it as no plugins", async () => {
    await settings(root, "{");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(root, ".claude/settings.json"), "{ not json", "utf8");
    expect((await discoverPlugins(root)).problems[0]).toMatchObject({ file: ".claude/settings.json" });
  });
});

describe("the fetch layer's limits", () => {
  it("refuses a path that leaves the plugin", () => {
    expect(insidePath("../x")).toBeUndefined();
    expect(insidePath("a/../../x")).toBeUndefined();
    expect(insidePath("/etc/passwd")).toBeUndefined();
    expect(insidePath("a\\b")).toBeUndefined();
    expect(insidePath("./a//b")).toBe("a/b");
  });

  it("refuses a tarball entry that climbs out, and a zip entry that does", async () => {
    await expect(hashTree(tarballEntries(tarball({ "../../escape.txt": "x" })))).rejects.toThrow(TreeError);
    await expect(hashTree(zipEntries(zip({ "../escape.txt": "x" }, "top")))).rejects.toThrow(TreeError);
  });

  it("stops at the total size before reading anything", async () => {
    await expect(hashTree([{ path: "big.bin", kind: "file", size: MAX_PLUGIN_BYTES + 1, read: async () => Buffer.alloc(0) }])).rejects.toThrow(/larger than/);
    const repo = join(base, "big");
    await repository(repo, { "a.txt": "x".repeat(2048) });
    const scratch = await scratchRepository({ timeoutMs: 10_000, allowFile: true });
    try {
      const commit = await fetchCommit(scratch.dir, fileUrl(repo), {}, { timeoutMs: 10_000, allowFile: true });
      const listed = await listTree(scratch.dir, commit, { timeoutMs: 10_000, allowFile: true });
      await expect(loadFiles(scratch.dir, listed, { timeoutMs: 10_000, allowFile: true, maxFiles: 100, maxBytes: 1024 })).rejects.toThrow(/larger than/);
      await expect(loadFiles(scratch.dir, listed, { timeoutMs: 10_000, allowFile: true, maxFiles: 0, maxBytes: 1 << 20 })).rejects.toThrow(/more than 0 files/);
    } finally {
      await scratch.dispose();
    }
  });

  it("hashes CRLF text the same as LF text", async () => {
    const lf = await hashTree([{ path: "SKILL.md", kind: "file", size: 4, read: async () => Buffer.from("a\nb\n") }]);
    const crlf = await hashTree([{ path: "SKILL.md", kind: "file", size: 6, read: async () => Buffer.from("a\r\nb\r\n") }]);
    expect(crlf.files["SKILL.md"]).toBe(lf.files["SKILL.md"]);
  });

  it("refuses git file:// URLs and loopback downloads outside tests", async () => {
    const repo = join(base, "local");
    await repository(repo, { "a.txt": "x" });
    const scratch = await scratchRepository({ timeoutMs: 10_000 });
    try {
      await expect(fetchCommit(scratch.dir, fileUrl(repo), {}, { timeoutMs: 10_000 })).rejects.toThrow();
    } finally {
      await scratch.dispose();
    }
    await expect(download(`${origin}/x`, { maxBytes: 10, timeoutMs: 5_000 })).rejects.toThrow(/not HTTPS/);
    await expect(download("https://127.0.0.1/x", { maxBytes: 10, timeoutMs: 5_000 })).rejects.toThrow(/loopback/);
    await expect(download("https://[::ffff:127.0.0.1]/x", { maxBytes: 10, timeoutMs: 5_000 })).rejects.toThrow(/loopback/);
    expect(forbiddenAddress("169.254.169.254")).toBe(true);
    expect(forbiddenAddress("::ffff:127.0.0.1")).toBe(true);
    expect(forbiddenAddress("::ffff:7f00:1")).toBe(true);
    expect(forbiddenAddress("::ffff:a9fe:a9fe")).toBe(true);
    expect(forbiddenAddress("::ffff:a00:5")).toBe(false);
    expect(forbiddenAddress("10.0.0.5")).toBe(false);
  });

  it("holds a git URL's host to the same rule as a download", () => {
    for (const url of [
      "https://127.0.0.2/acme/tools.git",
      "https://0.0.0.0/acme/tools.git",
      "https://[::ffff:127.0.0.1]/acme/tools.git",
      "http://169.254.169.254/latest/meta-data/x.git",
      "https://[fd00:ec2::254]/x.git",
      "https://tools.localhost/acme/tools.git",
      "ssh://git@127.0.0.1/acme/tools.git",
      "git@127.0.0.1:acme/tools.git",
      // A metadata service by its name, which git would resolve itself, and a host with a trailing dot.
      "http://metadata.google.internal/computeMetadata/v1/x.git",
      "git@metadata.google.internal:acme/tools.git",
      "https://localhost./acme/tools.git",
    ]) {
      expect(gitRemote(url, false), url).toMatchObject({ ok: false, reason: expect.stringMatching(/loopback, link-local or metadata/) });
    }
    for (const url of ["https://github.com/acme/tools.git", "git@github.com:acme/tools.git", "https://10.0.0.5/acme/tools.git"]) {
      expect(gitRemote(url, false), url).toEqual({ ok: true });
    }
  });

  it("refuses a git URL that reads as an option, and keeps credentials out of a recorded one", async () => {
    const scratch = await scratchRepository({ timeoutMs: 10_000 });
    try {
      await expect(fetchCommit(scratch.dir, "--upload-pack=touch /tmp/x", {}, { timeoutMs: 10_000 })).rejects.toThrow(/reads as an option/);
      await expect(fetchCommit(scratch.dir, "https://example.com/r.git", { ref: "--upload-pack=x" }, { timeoutMs: 10_000 })).rejects.toThrow(/not a branch/);
    } finally {
      await scratch.dispose();
    }
    expect(recordedGitUrl("https://user:token@git.example.com/acme/tools.git?x=1")).toBe("https://git.example.com/acme/tools.git");
    expect(recordedGitUrl("git@github.com:acme/tools.git")).toBe("git@github.com:acme/tools.git");
  });
});
