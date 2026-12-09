/**
 * Config files and `mcp.lock` come from the repository, so a pull request decides what is at those
 * paths: a symbolic link to a file elsewhere on the machine, a FIFO, a file of any size, or text that
 * is not JSON. Each is read only as a regular file within a bound, never through a link that leaves
 * the repository, and a parse error names a line and column without quoting the file.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverServers } from "../src/config/discover";
import { readLockfile, LockfileError } from "../src/lock/io";
import { discoverPlugins } from "../src/plugins/settings";

/** Text that is not JSON, standing in for whatever else is on the machine. */
const OUTSIDE_TEXT = "private-text-not-for-output";

let base: string;
let root: string;
let outside: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nulladrift-config-reads-")));
  root = join(base, "project");
  outside = join(base, "outside");
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
});

afterEach(() => rm(base, { recursive: true, force: true }));

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, "utf8");
}

const servers = JSON.stringify({ mcpServers: { helper: { command: "node", args: ["server.mjs"] } } });
const LEAVES = "is a symbolic link to outside the repository, which is not followed";

describe("a config file in the repository", () => {
  it("is not read through a symbolic link that leaves the repository", async () => {
    await write(join(outside, "elsewhere.txt"), `${OUTSIDE_TEXT}\n`);
    await write(join(outside, "servers.json"), servers);
    await symlink(join(outside, "elsewhere.txt"), join(root, ".mcp.json"));
    await mkdir(join(root, ".cursor"));
    await symlink(join(outside, "servers.json"), join(root, ".cursor", "mcp.json"));
    // A folder on the way that is a link out counts too.
    await symlink(outside, join(root, ".vscode"));
    await write(join(outside, "mcp.json"), JSON.stringify({ servers: { other: { command: "node" } } }));
    const discovery = await discoverServers(root);
    expect(discovery.servers).toEqual([]);
    expect(discovery.problems).toEqual([
      { file: ".mcp.json", reason: LEAVES },
      { file: ".vscode/mcp.json", reason: LEAVES },
      { file: ".cursor/mcp.json", reason: LEAVES },
    ]);
    expect(JSON.stringify(discovery)).not.toContain("private-text");
  });

  it("is read through a link that stays in the repository, and named on the command line from anywhere", async () => {
    await write(join(root, "shared", "servers.json"), servers);
    await symlink(join(root, "shared", "servers.json"), join(root, ".mcp.json"));
    await write(join(outside, "mine.json"), JSON.stringify({ mcpServers: { mine: { command: "node" } } }));
    const discovery = await discoverServers(root, [join(outside, "mine.json")]);
    expect(discovery.servers.map((server) => server.name)).toEqual(["helper", "mine"]);
    expect(discovery.problems).toEqual([]);
  });

  it("says where it is not JSON without quoting it", async () => {
    await write(join(root, ".mcp.json"), `{\n  "mcpServers": ${OUTSIDE_TEXT}\n}\n`);
    await write(join(root, ".claude", "settings.json"), `${OUTSIDE_TEXT}`);
    const discovery = await discoverServers(root);
    expect(discovery.problems).toEqual([{ file: ".mcp.json", reason: "not valid JSON: Unexpected character (line 2, column 17)" }]);
    const plugins = await discoverPlugins(root);
    expect(plugins.problems).toEqual([{ file: ".claude/settings.json", reason: "not valid JSON: Unexpected character (line 1, column 1)" }]);
  });

  it("is a problem when it is larger than any config file", async () => {
    await write(join(root, ".mcp.json"), JSON.stringify({ mcpServers: {}, padding: "x".repeat(1024 * 1024) }));
    expect((await discoverServers(root)).problems).toEqual([{ file: ".mcp.json", reason: "is larger than 1 MB" }]);
  });

  it.runIf(process.platform !== "win32")("is a problem, not a wait, when it is a FIFO", async () => {
    execFileSync("mkfifo", [join(root, ".mcp.json")]);
    await mkdir(join(root, ".claude"));
    execFileSync("mkfifo", [join(root, ".claude", "settings.json")]);
    expect((await discoverServers(root)).problems).toEqual([{ file: ".mcp.json", reason: "is not a regular file" }]);
    expect((await discoverPlugins(root)).problems).toEqual([{ file: ".claude/settings.json", reason: "is not a regular file" }]);
  }, 10_000);
});

describe("the lock", () => {
  it("is not read through a symbolic link that leaves the repository", async () => {
    await write(join(outside, "elsewhere.txt"), `${OUTSIDE_TEXT}\n`);
    await symlink(join(outside, "elsewhere.txt"), join(root, "mcp.lock"));
    await expect(readLockfile(join(root, "mcp.lock"), { projectRoot: root })).rejects.toThrow(LockfileError);
    await expect(readLockfile(join(root, "mcp.lock"), { projectRoot: root })).rejects.toThrow(`${join(root, "mcp.lock")} ${LEAVES}`);
  });

  it("is read where a person names it outside the project, link or not", async () => {
    await write(join(outside, "real.lock"), JSON.stringify({ lockfileVersion: 2, subjects: {} }));
    await symlink(join(outside, "real.lock"), join(outside, "mcp.lock"));
    expect((await readLockfile(join(outside, "mcp.lock"), { projectRoot: root })).subjects).toEqual({});
  });

  it("says where it is not JSON without quoting it", async () => {
    await write(join(root, "mcp.lock"), `${OUTSIDE_TEXT}\n`);
    await expect(readLockfile(join(root, "mcp.lock"), { projectRoot: root })).rejects.toThrow(
      new LockfileError(`${join(root, "mcp.lock")} is not valid JSON: Unexpected character (line 1, column 1)`),
    );
  });

  it.runIf(process.platform !== "win32")("is an error, not a wait, when it is a FIFO", async () => {
    execFileSync("mkfifo", [join(root, "mcp.lock")]);
    await expect(readLockfile(join(root, "mcp.lock"), { projectRoot: root })).rejects.toThrow(`could not read ${join(root, "mcp.lock")}: it is not a regular file`);
  }, 10_000);
});
