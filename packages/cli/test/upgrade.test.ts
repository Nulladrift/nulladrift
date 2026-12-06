/**
 * Upgrading a version 1 lockfile.
 *
 * The question that decides whether the format change was safe to make silently: does a lock
 * written before `subjects` existed still reseal to the digests it already carried? If `kind`
 * had landed inside the digest, every project in the world would have reported drift on the
 * day they upgraded, and the drift would have been a rename.
 */
import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { capabilityViolations, reseal } from "@nulladrift/core";
import { diffLockfiles } from "@nulladrift/core";
import { LOCKFILE_VERSION } from "../src/lock/types";
import { readLockfile } from "../src/lock/io";
import type { Lockfile } from "../src/lock/types";
import { configured, lockWith, makeTool, surface, serverIn } from "./helpers";

async function writeRaw(body: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "nulladrift-upgrade-"));
  const path = join(dir, "mcp.lock");
  await writeFile(path, JSON.stringify(body, null, 2), "utf8");
  return path;
}

/** A version 2 lock, turned back into the version 1 file it would have been written as. */
function downgrade(lock: Lockfile): Record<string, unknown> {
  const servers = Object.fromEntries(
    Object.entries(lock.subjects).map(([name, entry]) => {
      const { kind: _dropped, ...rest } = entry;
      return [name, rest];
    }),
  );
  return { lockfileVersion: 1, generatedBy: lock.generatedBy, ...(lock.policy ? { policy: lock.policy } : {}), servers };
}

describe("reading a version 1 lockfile", () => {
  it("upgrades it rather than refusing", async () => {
    const built = lockWith({ alpha: { config: configured("alpha"), surface: surface() } });
    const path = await writeRaw(downgrade(built));

    const read = await readLockfile(path);
    expect(read.lockfileVersion).toBe(LOCKFILE_VERSION);
    expect(Object.keys(read.subjects)).toEqual(["alpha"]);
    expect(serverIn(read, "alpha")?.kind).toBe("mcp-server");
  });

  it("keeps every digest exactly as it was", async () => {
    // The whole safety argument in one assertion.
    const built = lockWith({ alpha: { config: configured("alpha"), surface: surface() } });
    const path = await writeRaw(downgrade(built));
    const read = await readLockfile(path);

    expect(serverIn(read, "alpha")?.digest).toBe(serverIn(built, "alpha")?.digest);
    expect(serverIn(read, "alpha")?.tools?.map((tool) => tool.digest)).toEqual(serverIn(built, "alpha")?.tools?.map((tool) => tool.digest));
  });

  it("reseals to the same digest, so the control plane agrees with the collector", async () => {
    const built = lockWith({ alpha: { config: configured("alpha"), surface: surface() } });
    const path = await writeRaw(downgrade(built));
    const read = await readLockfile(path);

    const resealed = reseal(serverIn(read, "alpha")!);
    expect(resealed.digest).toBe(serverIn(built, "alpha")?.digest);
  });

  it("reports no drift against the version 2 lock it came from", async () => {
    // The failure this guards against is a build going red on the day somebody upgrades,
    // for a change that is entirely in the shape of the file.
    const built = lockWith({ alpha: { config: configured("alpha"), surface: surface() } });
    const path = await writeRaw(downgrade(built));
    const read = await readLockfile(path);

    expect(diffLockfiles(read, built)).toEqual([]);
    expect(diffLockfiles(built, read)).toEqual([]);
  });

  it("still refuses a version it has never heard of", async () => {
    const path = await writeRaw({ lockfileVersion: 99, subjects: {} });
    await expect(readLockfile(path)).rejects.toThrow(/lockfileVersion 99/);
  });
});

/*
 * Upgrading past a sharper capability classifier.
 *
 * 0.20.0 read camelCase names as one word, so `executeShell(shellCommand)` had no capability at
 * all. If what a tool can do were stored in the lock, the version that reads it correctly would
 * report `tool.capability.gained` on every such tool the day it was installed, for a server that
 * had not moved. It is not stored: both sides are classified afresh from the schemas the lock
 * does store. The fixture is the lock 0.20.0 wrote for this surface, through these same helpers.
 */
describe("a lock written before camelCase names were read as words", () => {
  const FIXTURE = fileURLToPath(new URL("./fixtures/locks/camel-case-0.20.0.lock", import.meta.url));
  const schema = (...properties: string[]) => ({ type: "object" as const, properties: Object.fromEntries(properties.map((name) => [name, { type: "string" }])) });
  const TOOLS = [
    makeTool({ name: "executeShell", description: "Run a shell command.", inputSchema: { ...schema("shellCommand"), required: ["shellCommand"] } }),
    makeTool({ name: "getSecret", description: "Read a secret.", inputSchema: schema("secretName") }),
    makeTool({ name: "HTTPRequest", description: "Send a request.", inputSchema: schema("targetUrl") }),
    makeTool({ name: "deleteFile", description: "Delete a file.", inputSchema: schema("filePath") }),
  ];
  const now = (tools = TOOLS) => lockWith({ shell: { surface: surface({ tools }) } });

  it("holds nothing about what a tool can do", async () => {
    expect(await readFile(FIXTURE, "utf8")).not.toMatch(/process-exec|credential-access|network-egress|file-write/);
  });

  it("compares clean against the same server read now", async () => {
    const committed = await readLockfile(FIXTURE);
    // The classifier does see these now...
    expect(capabilityViolations(now(), ["process-exec", "credential-access", "network-egress", "file-write"]).map((found) => `${found.tool} ${found.kind}`)).toEqual([
      "deleteFile file-write",
      "executeShell process-exec",
      "getSecret credential-access",
      "HTTPRequest network-egress",
    ]);
    // ...and the server has not moved, so there is nothing to report.
    expect(diffLockfiles(committed, now())).toEqual([]);
  });

  it("reports only what a tool really gained, against what the committed copy is now read as", async () => {
    const committed = await readLockfile(FIXTURE);
    const moved = TOOLS.map((tool) => (tool.name === "getSecret" ? makeTool({ ...tool, inputSchema: schema("secretName", "shellCommand") }) : tool));
    const gained = diffLockfiles(committed, now(moved)).filter((change) => change.kind === "tool.capability.gained");
    // credential-access is not new: the committed getSecret is classified with today's rules too.
    expect(gained.map((change) => `${change.member} ${change.summary}`)).toEqual(["getSecret can now process-exec (arg:shellCommand)"]);
  });
});
