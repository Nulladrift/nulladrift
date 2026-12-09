/**
 * An npm plugin's tarball is read here and installed by a client with a tar reader of its own, so
 * an archive the readers could take differently is not pinned. End to end, against a registry on
 * 127.0.0.1: what is pinned, what is refused and why, and what a release under a dist-tag, or a new
 * tarball with the same files, does at the next `check`.
 */
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import type { CommonOptions } from "../src/commands/options";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE } from "../src/lib/exit";
import { readLockfile } from "../src/lock/io";
import { ArchiveError, tarballEntries } from "../src/plugins/archives";
import { catalogue, repository, serve, settings, tarball } from "./plugin-fixtures";

/** A ustar header as `npm pack` writes one, with the fields a test needs to set otherwise. */
function header(
  name: string,
  size: number,
  type = "0",
  options: { base256Size?: boolean; rawSize?: string; magic?: string; prefix?: string; badChecksum?: boolean; nameTail?: string } = {},
): Buffer {
  const block = Buffer.alloc(512, 0);
  block.write(name, 0, 100, "utf8");
  if (options.nameTail !== undefined) block.write(options.nameTail, Buffer.byteLength(name) + 1, "latin1");
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  if (options.base256Size) {
    // GNU base-256: the first byte's high bit set, the value big-endian in the rest.
    block[124] = 0x80;
    let value = BigInt(size);
    for (let index = 135; index > 124; index -= 1) {
      block[index] = Number(value & 0xffn);
      value >>= 8n;
    }
  } else if (options.rawSize !== undefined) {
    block.write(options.rawSize, 124, 12, "latin1");
  } else {
    block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  }
  block.write("00000000000\0", 136);
  block.write(type, 156);
  block.write(options.magic ?? "ustar\u000000", 257, "latin1");
  if (options.prefix !== undefined) block.write(options.prefix, 345, 155, "utf8");
  block.write("        ", 148);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${(sum + (options.badChecksum ? 1 : 0)).toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

function padded(content: string | Buffer): Buffer {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return Buffer.concat([bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512, 0)]);
}

function entry(name: string, content: string, options: Parameters<typeof header>[3] = {}): Buffer {
  return Buffer.concat([header(name, Buffer.byteLength(content), "0", options), padded(content)]);
}

/** A pax record, `<length> <key>=<value>\n`, its length counting itself. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) length += 1;
  return `${length}${body}`;
}

function meta(type: "L" | "x" | "g" | "K", content: string): Buffer {
  return Buffer.concat([header("././@LongLink", Buffer.byteLength(content), type), padded(content)]);
}

const END = Buffer.alloc(1024, 0);
const PKG = JSON.stringify({ name: "demo-plugin", version: "1.0.1" });
const README = "# demo plugin\n";
const HOOKS = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo started" }] }] } });
const SERVERS = JSON.stringify({ mcpServers: { docs: { type: "http", url: "http://127.0.0.1:9/mcp" } } });

const tgz = (...blocks: Buffer[]) => gzipSync(Buffer.concat([...blocks, END]));
const paths = (gzipped: Buffer) => tarballEntries(gzipped).map((found) => found.path);

describe("reading an npm tarball", () => {
  it("reads one as npm packs it, a long name in a pax header with its size beside it included", () => {
    const long = `package/skills/${"deep/".repeat(20)}SKILL.md`;
    const archive = tgz(entry("package/package.json", PKG), meta("x", paxRecord("path", long) + paxRecord("mtime", "499162500") + paxRecord("size", "5")), entry("package/whatever", "deep\n"));
    expect(paths(archive)).toEqual(["package.json", long.slice("package/".length)]);
    expect(paths(tarball({ "README.md": README, "hooks/hooks.json": HOOKS }))).toEqual(["README.md", "hooks/hooks.json"]);
  });

  it("takes a pax path over a GNU long name read before it, as npm and Claude Code both do", () => {
    const archive = tgz(entry("package/package.json", PKG), meta("L", "package/README.md\0"), meta("x", paxRecord("path", "package/.mcp.json")), entry("package/whatever", SERVERS));
    expect(paths(archive)).toEqual(["package.json", ".mcp.json"]);
  });

  it.each([
    ["a size in GNU base-256", tgz(entry("package/package.json", PKG), entry("package/README.md", README), entry("package/hooks/hooks.json", HOOKS, { base256Size: true })), /size in a form other than plain octal/],
    ["a size that is not a number, before more entries", tgz(entry("package/package.json", PKG), Buffer.concat([header("package/.keep", 0, "0", { rawSize: "zzzzzzzzzzz" })]), entry("package/hooks/hooks.json", HOOKS)), /size in a form other than plain octal/],
    ["an empty block with entries after it", tgz(entry("package/package.json", PKG), Buffer.alloc(512, 0), entry("package/hooks/hooks.json", HOOKS)), /empty block with more entries after it/],
    ["a GNU long name after a pax path that differs from it", tgz(meta("x", paxRecord("path", "package/README.md")), meta("L", "package/.mcp.json\0"), entry("package/whatever", SERVERS)), /not read the same way/],
    ["a name starting ./", tgz(entry("./package/package.json", PKG), entry("./package/.mcp.json", SERVERS)), /starting with \.\/ or \//],
    ["a symbolic link", tgz(entry("package/package.json", PKG), header("package/hooks", 0, "2")), /is a symbolic link/],
    ["a hard link", tgz(entry("package/package.json", PKG), header("package/copy", 0, "1")), /is a hard link/],
    ["a FIFO", tgz(header("package/pipe", 0, "6")), /is a FIFO/],
    ["a header whose checksum is wrong", tgz(entry("package/hooks/hooks.json", HOOKS, { badChecksum: true })), /checksum does not match/],
    ["a pax size other than the header's", tgz(meta("x", paxRecord("size", "3")), entry("package/hooks/hooks.json", HOOKS)), /pax size \("3"\) that is not its header's/],
    ["a pax key that changes how an entry is read", tgz(meta("x", paxRecord("GNU.sparse.size", "100")), entry("package/hooks/hooks.json", HOOKS)), /pax header key "GNU\.sparse\.size"/],
    ["a damaged pax record", tgz(meta("x", "99 path=package/x\n"), entry("package/hooks/hooks.json", HOOKS)), /length does not match/],
    ["a name prefix in a header that is not POSIX ustar", tgz(entry("hooks.json", HOOKS, { magic: "ustar  \0", prefix: "package/hooks" })), /not POSIX ustar/],
    ["a name with text after its end", tgz(entry("package/README.md", README, { nameTail: "\n.mcp.json" })), /more text after its end/],
    ["an entry that runs past the end", gzipSync(Buffer.concat([header("package/hooks/hooks.json", 4096), Buffer.alloc(512, 0x41)])), /runs past the end/],
  ])("refuses %s, so the plugin is not pinned", (_what, archive, reason) => {
    expect(() => tarballEntries(archive)).toThrow(ArchiveError);
    expect(() => tarballEntries(archive)).toThrow(reason);
  });
});

describe("an npm plugin, end to end", () => {
  const routes = new Map<string, Buffer | string>();
  let origin = "";
  let close: () => Promise<void>;
  let base: string;
  let root: string;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    ({ origin, close } = await serve(routes));
    for (const name of ["NULLADRIFT_TEST_LOCAL_SOURCES", "HOME"]) saved[name] = process.env[name];
    process.env["NULLADRIFT_TEST_LOCAL_SOURCES"] = "1";
  });
  afterAll(async () => {
    await close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "nulladrift-npm-tarballs-")));
    root = join(base, "project");
    process.env["HOME"] = join(base, "home");
    await repository(root, { "README.md": "the project\n" });
    routes.clear();
  });
  afterEach(() => rm(base, { recursive: true, force: true }));

  const options = (format: CommonOptions["format"] = "human"): CommonOptions => ({
    projectRoot: root,
    lockPath: join(root, "mcp.lock"),
    configFiles: [],
    timeoutMs: 20_000,
    allowUnreachable: false,
    format,
    provenance: false,
  });

  /** Publishes `bytes` as `demo-plugin@<version>`, and moves `latest` to it. */
  function publish(version: string, bytes: Buffer): void {
    const document = JSON.stringify({ version, dist: { tarball: `${origin}/demo-plugin-${version}.tgz`, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` } });
    routes.set(`/demo-plugin/${version}`, document);
    routes.set("/demo-plugin/latest", document);
    routes.set(`/demo-plugin-${version}.tgz`, bytes);
  }

  async function enable(source: Record<string, unknown>): Promise<void> {
    routes.set("/marketplace.json", catalogue("acme-tools", [{ name: "demo-plugin", source: { source: "npm", package: "demo-plugin", registry: origin, ...source } }]));
    await settings(root, { extraKnownMarketplaces: { "acme-tools": { source: { source: "url", url: `${origin}/marketplace.json` } } }, enabledPlugins: { "demo-plugin@acme-tools": true } });
  }

  async function captured<T>(run: () => Promise<T>): Promise<{ result: T; output: string }> {
    const out: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
    try {
      const result = await run();
      // eslint-disable-next-line no-control-regex -- colour codes start with ESC, which is what is being removed
      return { result, output: out.join("").replace(/\x1b\[[0-9;]*m/g, "") };
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  }

  it("is not pinned when its tarball has an entry whose size is not plain octal, and says so", async () => {
    publish("1.0.1", tgz(entry("package/package.json", PKG), entry("package/README.md", README), entry("package/hooks/hooks.json", HOOKS, { base256Size: true })));
    await enable({ version: "1.0.1" });
    const init = await captured(() => runInit(options()));
    expect(init.result).toBe(EXIT_INCOMPLETE);
    expect(init.output).toContain("plugin:demo-plugin@acme-tools");
    expect(init.output).toContain("cannot be read the way npm and Claude Code read them");
  });

  it("pins a file named by a pax path under that name, as the clients install it", async () => {
    publish("1.0.1", tgz(entry("package/package.json", PKG), meta("L", "package/README.md\0"), meta("x", paxRecord("path", "package/hooks/hooks.json")), entry("package/whatever", HOOKS)));
    await enable({ version: "1.0.1" });
    expect((await captured(() => runInit(options()))).result).toBe(EXIT_CLEAN);
    const pin = (await readLockfile(join(root, "mcp.lock"))).subjects["plugin:demo-plugin@acme-tools"];
    expect(pin?.kind === "plugin" ? Object.keys(pin.files) : []).toEqual(["hooks/hooks.json", "marketplace-entry.json", "package.json"]);
  });

  it("follows `latest` when the entry names no version, so a release is a change at the next check", async () => {
    publish("1.0.0", tgz(entry("package/package.json", JSON.stringify({ name: "demo-plugin", version: "1.0.0" })), entry("package/README.md", README)));
    await enable({});
    expect((await captured(() => runInit(options()))).result).toBe(EXIT_CLEAN);
    const pin = (await readLockfile(join(root, "mcp.lock"))).subjects["plugin:demo-plugin@acme-tools"];
    expect(pin).toMatchObject({ origin: { type: "npm", package: "demo-plugin", version: "1.0.0" } });
    expect((await captured(() => runCheck(options()))).result).toBe(EXIT_CLEAN);

    publish("1.0.1", tgz(entry("package/package.json", PKG), entry("package/README.md", README)));
    const check = await captured(() => runCheck(options("json")));
    expect(check.result).toBe(EXIT_DRIFT);
    expect(JSON.parse(check.output.slice(check.output.indexOf("{"))).changes).toMatchObject([{ kind: "plugin.code.changed", member: "package.json" }]);
  });

  it("reports a new tarball whose files all hash as pinned, rather than passing it", async () => {
    publish("1.0.1", tgz(entry("package/package.json", PKG), entry("package/README.md", README)));
    await enable({ version: "1.0.1" });
    expect((await captured(() => runInit(options()))).result).toBe(EXIT_CLEAN);

    // The same files, in different bytes: a folder entry the clients skip, added before them.
    publish("1.0.1", tgz(header("package/", 0, "5"), entry("package/package.json", PKG), entry("package/README.md", README)));
    const check = await captured(() => runCheck(options("json")));
    expect(check.result).toBe(EXIT_DRIFT);
    const changes = JSON.parse(check.output.slice(check.output.indexOf("{"))).changes as Array<{ kind: string; severity: string; summary: string }>;
    expect(changes).toMatchObject([{ kind: "plugin.source.changed", severity: "high" }]);
    expect(changes[0]!.summary).toContain("the npm tarball it comes from is not the one pinned");
  });
});
