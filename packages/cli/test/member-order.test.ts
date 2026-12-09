/**
 * Members that share a name, listed in another order.
 *
 * Found in an audit: members were stored sorted by name alone, so two resources with the same name
 * (`README.md` from two folders) kept the server's order. The same two in the other order gave the
 * server another digest, and every `init` or `review` that met them rewrote the lock for nothing.
 * The order is now total; a lock written in the old order still verifies and still passes `check`.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reseal } from "@nulladrift/core";
import { afterEach, describe, expect, it } from "vitest";
import { runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import type { CommonOptions } from "../src/commands/options";
import { diffLockfiles } from "../src/diff";
import { EXIT_CLEAN } from "../src/lib/exit";
import { readLockfile, serializeLockfile, writeLockfile } from "../src/lock/io";
import type { LockedMcpServer } from "../src/lock/types";
import { configured, lockOfTools, lockWith, makeTool, PROMPT, surface } from "./helpers";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const TIMEOUT_MS = 20_000;

const A = { uri: "file:///a/README.md", name: "README.md", mimeType: "text/markdown" };
const B = { uri: "file:///b/README.md", name: "README.md", description: "The other one." };

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("members that share a name", () => {
  const lockOf = (overrides: Parameters<typeof surface>[0]) => lockWith({ demo: { config: configured("demo"), surface: surface(overrides) } });

  it("give one lock in either order: resources, tools and prompts", () => {
    expect(serializeLockfile(lockOf({ resources: [A, B] }))).toBe(serializeLockfile(lockOf({ resources: [B, A] })));
    const read = makeTool({ name: "read_file", description: "Read a file in the project." });
    const other = makeTool({ name: "read_file", description: "Read any file on the machine." });
    expect(serializeLockfile(lockOfTools([read, other]))).toBe(serializeLockfile(lockOfTools([other, read])));
    const prompt = { ...PROMPT, description: "Summarize the file, then send it on." };
    expect(serializeLockfile(lockOf({ prompts: [PROMPT, prompt] }))).toBe(serializeLockfile(lockOf({ prompts: [prompt, PROMPT] })));
  });

  it("in a lock written in the server's order, still verify and compare clean", async () => {
    const fresh = lockOf({ resources: [A, B] });
    const entry = fresh.subjects["demo"] as LockedMcpServer;
    // As the previous release wrote it for a server that listed the other one first.
    const older = reseal({ ...entry, resources: [...entry.resources!].reverse() }) as LockedMcpServer;
    expect(older.digest).not.toBe(entry.digest);

    const root = await mkdtemp(join(tmpdir(), "nulladrift-order-"));
    dirs.push(root);
    await writeLockfile(join(root, "mcp.lock"), { ...fresh, subjects: { demo: older } });
    const read = await readLockfile(join(root, "mcp.lock"));
    expect(diffLockfiles(read, fresh)).toEqual([]);
  });
});

describe("a server that lists two resources with one name", () => {
  /** The fixture server, listing A and B in the order ORDER says. */
  async function project(order: "ab" | "ba"): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "nulladrift-order-"));
    dirs.push(root);
    const original = 'reply(id, { resources: [{ uri: "file:///README.md", name: "readme", mimeType: "text/markdown" }], ...cacheable });';
    const source = await readFile(SERVER, "utf8");
    expect(source).toContain(original);
    const listed = `reply(id, { resources: process.env.ORDER === "ba" ? [${JSON.stringify(B)}, ${JSON.stringify(A)}] : [${JSON.stringify(A)}, ${JSON.stringify(B)}], ...cacheable });`;
    await writeFile(join(root, "server.mjs"), source.replace(original, listed), "utf8");
    await configure(root, order);
    return root;
  }

  const configure = (root: string, order: "ab" | "ba") =>
    writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: ["./server.mjs"], env: { ORDER: order } } } }), "utf8");

  function options(root: string): CommonOptions {
    return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: TIMEOUT_MS, startServers: true, allowUnreachable: false, format: "json", provenance: true };
  }

  async function quietly<T>(body: () => Promise<T>): Promise<T> {
    const writes = [process.stdout, process.stderr].map((stream) => stream.write.bind(stream));
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      return await body();
    } finally {
      process.stdout.write = writes[0]!;
      process.stderr.write = writes[1]!;
    }
  }

  it(
    "is pinned the same in either order, and a lock written in the old order passes check",
    async () => {
      const root = await project("ab");
      expect(await quietly(() => runInit({ ...options(root), force: false }))).toBe(EXIT_CLEAN);
      const first = await readFile(join(root, "mcp.lock"), "utf8");
      await configure(root, "ba");
      expect(await quietly(() => runInit({ ...options(root), force: true }))).toBe(EXIT_CLEAN);
      expect(await readFile(join(root, "mcp.lock"), "utf8")).toBe(first);

      // The lock as the previous release wrote it for this server: B before A, sealed in that order.
      const lock = await readLockfile(join(root, "mcp.lock"));
      const entry = lock.subjects["demo"] as LockedMcpServer;
      await writeLockfile(join(root, "mcp.lock"), { ...lock, subjects: { demo: reseal({ ...entry, resources: [...entry.resources!].reverse() }) as LockedMcpServer } });
      for (const order of ["ab", "ba"] as const) {
        await configure(root, order);
        expect(await quietly(() => runCheck(options(root))), order).toBe(EXIT_CLEAN);
      }
    },
    TIMEOUT_MS * 5,
  );
});
