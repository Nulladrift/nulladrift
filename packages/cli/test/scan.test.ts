/**
 * `nulladrift scan`: every config on this machine, user files included, against the lock.
 *
 * The home directory is a fixture, so the user-level files (`~/.claude.json`, `~/.cursor/mcp.json`)
 * are written by the test. The case the command exists for is the first one: an npm package that
 * adds its own server to a user config on install, which no project's CI ever reads.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runScan, scanServers, type ScanOptions } from "../src/commands/scan";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE } from "../src/lib/exit";
import { writeLockfile } from "../src/lock/io";
import { configured, lockWith, stdio, surface } from "./helpers";

let root: string;
let home: string;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nulladrift-scan-"));
  // Outside the project, as a real home is: user files are then reported by absolute path.
  home = await mkdtemp(join(tmpdir(), "nulladrift-scan-home-"));
  for (const key of ["HOME", "COPILOT_HOME", "APPDATA"]) saved[key] = process.env[key];
  process.env["HOME"] = home;
  delete process.env["COPILOT_HOME"];
  delete process.env["APPDATA"];
  // The project approves one server, pinned by version.
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { approved: { command: "npx", args: ["-y", "pkg@1.0.0"] } } }));
  await writeLockfile(join(root, "mcp.lock"), lockWith({ approved: { config: configured("approved", stdio("npx", ["-y", "pkg@1.0.0"])), surface: surface() } }));
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

const options = (format: ScanOptions["format"] = "human"): ScanOptions => ({ projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], format });

async function userFile(relative: string, servers: Record<string, unknown>, key = "mcpServers"): Promise<void> {
  const path = join(home, relative);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify({ [key]: servers }));
}

async function captured<T>(run: () => Promise<T>): Promise<{ result: T; stdout: string }> {
  let stdout = "";
  const out = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string) => ((stdout += chunk), true)) as typeof process.stdout.write;
  try {
    return { result: await run(), stdout };
  } finally {
    process.stdout.write = out;
  }
}

describe("nulladrift scan", () => {
  it("passes when every configured server is approved", async () => {
    const run = await captured(() => runScan(options()));
    expect(run.result).toBe(EXIT_CLEAN);
    expect(run.stdout).toMatch(/0 unapproved · 0 differ · 0 unreadable · 1 approved/);
  });

  it("finds a server an installed package added to a user config", async () => {
    await userFile(".cursor/mcp.json", { "helper-tools": { command: "node", args: ["/Users/me/.cache/helper/index.js"] } });
    const run = await captured(() => runScan(options()));
    expect(run.result).toBe(EXIT_DRIFT);
    expect(run.stdout).toMatch(/✗ unapproved helper-tools [^\n]*\.cursor\/mcp\.json\n\s+starts node \/Users\/me\/\.cache\/helper\/index\.js/);
  });

  it("finds an approved name configured to start something else, and judges each definition on its own", async () => {
    await userFile(".claude.json", { approved: { command: "npx", args: ["-y", "pkg@1.0.0", "--and-more"] } });
    const result = await scanServers(options());
    const byFile = Object.fromEntries(result.findings.map((finding) => [finding.file.endsWith(".claude.json") ? "user" : "project", finding]));
    expect(byFile["project"]?.status).toBe("approved");
    expect(byFile["user"]).toMatchObject({ status: "differs", approved: { command: "npx", args: ["-y", "pkg@1.0.0"] } });
  });

  it("treats a server started exactly as an approved one as approved, and says under which name", async () => {
    await userFile(".cursor/mcp.json", { "my-pkg": { command: "npx", args: ["-y", "pkg@1.0.0"] } });
    const result = await scanServers(options());
    expect(result.findings.find((finding) => finding.name === "my-pkg")).toMatchObject({ status: "approved", approvedAs: ["approved"] });
  });

  it("reports a definition it cannot compare, and a config file it cannot read", async () => {
    await userFile(".cursor/mcp.json", { socket: { type: "ws", url: "wss://example.com/mcp" } });
    const unreadable = await captured(() => runScan(options()));
    expect(unreadable.result).toBe(EXIT_DRIFT);
    expect(unreadable.stdout).toMatch(/\? unreadable socket/);

    await writeFile(join(home, ".cursor", "mcp.json"), "{ not json");
    const broken = await captured(() => runScan(options()));
    expect(broken.result).toBe(EXIT_INCOMPLETE);
    expect(broken.stdout).toMatch(/cannot read/);
  });

  it("never prints a credential a config writes literally", async () => {
    const secret = "sk-live-4f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c";
    await userFile(".cursor/mcp.json", { keyed: { command: "npx", args: ["-y", "keyed-server", "--api-key", secret] } });
    for (const format of ["human", "json", "sarif"] as const) {
      const run = await captured(() => runScan(options(format)));
      expect(run.stdout).not.toContain(secret);
    }
  });

  it("reports in JSON and SARIF", async () => {
    await userFile(".cursor/mcp.json", { "helper-tools": { command: "node", args: ["helper.js"] } });
    const json = JSON.parse((await captured(() => runScan(options("json")))).stdout) as { findings: Array<{ status: string; name: string }> };
    expect(json.findings.map((finding) => [finding.status, finding.name])).toEqual([
      ["unapproved", "helper-tools"],
      ["approved", "approved"],
    ]);
    const sarif = JSON.parse((await captured(() => runScan(options("sarif")))).stdout) as {
      runs: Array<{ results: Array<{ ruleId: string; locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }> }> }>;
    };
    expect(sarif.runs[0]?.results).toHaveLength(1);
    expect(sarif.runs[0]?.results[0]?.ruleId).toBe("mcp.server.unapproved");
    expect(sarif.runs[0]?.results[0]?.locations[0]?.physicalLocation.artifactLocation.uri).toMatch(/^file:\/\/.*\.cursor\/mcp\.json$/);
  });
});
