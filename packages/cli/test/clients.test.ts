/**
 * The clients added in 0.21.0: Zed, Codex, Gemini CLI, Roo Code, Kiro, Amazon Q Developer and
 * Cline, and since then Antigravity, and Kiro's and Amazon Q Developer CLI's agent files. Each file
 * is read where its client keeps it, in its own syntax, with its own entry shape, and with only the
 * placeholders its client fills. Fixtures are under `fixtures/clients/`, one per client and scope.
 *
 * And the lock: a server from one of them, or from Devin, is written under its client's own name,
 * which CLI 0.21.0 and control plane 0.7.0 read; 0.21.0 to 0.23.0 wrote it as `generic`. A name this
 * version does not know is still read, as `generic`.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runInit } from "../src/commands/init";
import { runPush } from "../src/commands/push";
import type { CommonOptions } from "../src/commands/options";
import {
  candidateConfigFiles,
  clineMcpSettingsPath,
  codexHome,
  discoverServers,
  kiroHome,
  MAX_AGENT_FOLDER_ENTRIES,
  vscodeUserDir,
  zedConfigDir,
  type Discovery,
} from "../src/config/discover";
import { expandField, type ExpandContext } from "../src/config/expand";
import { CLIENT_DIALECT, CLIENT_MAP_KEY, parseServerMap } from "../src/config/parsers";
import type { ConfiguredServer } from "../src/config/types";
import { EXIT_CLEAN } from "../src/lib/exit";
import { buildLockedServer, lockTransport } from "../src/lock/build";
import { readLockfile, serializeLockfile } from "../src/lock/io";
import { LOCK_CLIENTS, lockClient, type ClientKind } from "../src/lock/types";
import { configured, lockWith, serverIn, settingsNotFound, stdio, surface } from "./helpers";

const FIXTURES = fileURLToPath(new URL("./fixtures/clients/", import.meta.url));
const PROJECT = join(FIXTURES, "project");
const HOME = join(FIXTURES, "home");
const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));

/** Every variable that moves a client's file, unset, so the machine running the tests cannot. */
const LOCATIONS = [
  "XDG_CONFIG_HOME",
  "FLATPAK_XDG_CONFIG_HOME",
  "VSCODE_PORTABLE",
  "VSCODE_APPDATA",
  "CODEX_HOME",
  "GEMINI_CLI_HOME",
  "KIRO_HOME",
  "CLINE_MCP_SETTINGS_PATH",
  "CLINE_DATA_DIR",
  "CLINE_DIR",
  "COPILOT_HOME",
];

/** `run` with these variables set (undefined: unset), and every location variable unset unless named. */
async function withEnv<T>(env: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const all = { ...Object.fromEntries(LOCATIONS.map((name) => [name, undefined])), ...env };
  const saved = Object.fromEntries(Object.keys(all).map((name) => [name, process.env[name]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(all);
  try {
    return await run();
  } finally {
    apply(saved);
  }
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function temporary(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const byName = (discovery: Discovery): Record<string, ConfiguredServer> => Object.fromEntries(discovery.servers.map((server) => [server.name, server]));

/** The variables the project fixtures read. Each value says which client filled it. */
const FIXTURE_ENV = {
  ZED_FIXTURE_ARG: "zed-filled",
  ZED_FIXTURE_LEVEL: "zed-filled",
  ZED_FIXTURE_TOKEN: "zed-filled",
  CODEX_FIXTURE_ARG: "codex-filled",
  CODEX_FIXTURE_TOKEN: "codex-token",
  CODEX_FIXTURE_BEARER: "codex-bearer",
  CODEX_FIXTURE_KEY: "codex-key",
  NOT_EXPANDED: "filled-by-mistake",
  GEMINI_FIXTURE_DIR: "/srv/data",
  GEMINI_FIXTURE_KEY: undefined,
  GEMINI_FIXTURE_TOKEN: "gemini-token",
  ROO_FIXTURE_KEY: "roo-key",
  ROO_NOT_EXPANDED: "filled-by-mistake",
  KIRO_FIXTURE_ARG: "filled-by-mistake",
  KIRO_FIXTURE_KEY: "kiro-key",
  Q_FIXTURE_KEY: "filled-by-mistake",
  CLINE_FIXTURE_KEY: "cline-key",
  ANTIGRAVITY_FIXTURE_ARG: "filled-by-mistake",
  ANTIGRAVITY_FIXTURE_KEY: "filled-by-mistake",
};

describe("each new client's project file, read by default", () => {
  let discovery: Discovery;
  let servers: Record<string, ConfiguredServer>;

  beforeAll(async () => {
    const home = await mkdtemp(join(tmpdir(), "nulladrift-clients-home-"));
    dirs.push(home);
    discovery = await withEnv({ HOME: home, ...FIXTURE_ENV }, () => discoverServers(PROJECT));
    servers = byName(discovery);
  });

  it("finds every server in every file, and reports no problem", () => {
    expect(discovery.problems).toEqual([]);
    expect(Object.keys(servers).sort()).toEqual(
      [
        "antigravity-everything",
        "antigravity-remote",
        "antigravity-url",
        "codex-everything",
        "codex-remote",
        "gemini-everything",
        "gemini-http",
        "gemini-sse",
        "kiro-agent",
        "kiro-agent-remote",
        "kiro-everything",
        "kiro-remote",
        "q-agent",
        "q-everything",
        "q-remote",
        "roo-everything",
        "roo-http",
        "roo-sse",
        "zed-everything",
        "zed-legacy",
        "zed-remote",
      ].sort(),
    );
    expect(discovery.userConfigsSkipped).toEqual([]);
  });

  it("says which client and file each came from", () => {
    const files: Record<string, [ClientKind, string]> = {
      "zed-everything": ["zed", ".zed/settings.json"],
      "codex-everything": ["codex", ".codex/config.toml"],
      "gemini-everything": ["gemini-cli", ".gemini/settings.json"],
      "roo-everything": ["roo-code", ".roo/mcp.json"],
      "kiro-everything": ["kiro", ".kiro/settings/mcp.json"],
      "q-everything": ["amazon-q", ".amazonq/mcp.json"],
      "antigravity-everything": ["antigravity", ".agents/mcp_config.json"],
      "kiro-agent": ["kiro", ".kiro/agents/backend.json"],
      "q-agent": ["amazon-q", ".amazonq/cli-agents/dev.json"],
    };
    for (const [name, [client, file]] of Object.entries(files)) expect(servers[name]?.source).toEqual({ client, file, scope: "project" });
  });

  it("Zed: reads JSONC, both command shapes and a URL, fills no placeholder, and skips an extension's server with the reason", () => {
    expect(servers["zed-everything"]?.transport).toMatchObject({
      type: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", "${ZED_FIXTURE_ARG}"],
      env: { LOG_LEVEL: "${ZED_FIXTURE_LEVEL}" },
      // Zed starts a server in the project.
      cwd: PROJECT,
    });
    expect(servers["zed-legacy"]?.transport).toMatchObject({ type: "stdio", command: "node", args: ["legacy.mjs"], env: { MODE: "old" } });
    expect(servers["zed-remote"]?.transport).toMatchObject({ type: "http", url: "https://mcp.example.com/zed", headers: { Authorization: "Bearer ${ZED_FIXTURE_TOKEN}" } });
    const extension = discovery.skipped.find((entry) => entry.serverName === "zed-extension");
    expect(extension?.message).toMatch(/provided by a Zed extension/);
    expect(extension?.source).toEqual({ client: "zed", file: ".zed/settings.json" });
  });

  it("Codex: reads TOML 1.1, takes env_vars and header credentials from the environment, and fills no placeholder", () => {
    const local = servers["codex-everything"]!;
    expect(local.transport).toMatchObject({
      type: "stdio",
      args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", "${CODEX_FIXTURE_ARG}"],
      cwd: join(PROJECT, "tools"),
      env: { MODE: "${NOT_EXPANDED}", CODEX_FIXTURE_TOKEN: "codex-token" },
    });
    // The lock has the variable's name, and its value nowhere.
    expect(lockTransport(local)).toMatchObject({ envKeys: ["CODEX_FIXTURE_TOKEN", "MODE"], cwd: "tools" });
    expect(local.transport.filled).toEqual([{ name: "CODEX_FIXTURE_TOKEN", value: "codex-token" }]);

    const remote = servers["codex-remote"]!;
    expect(remote.transport).toMatchObject({
      type: "http",
      url: "https://mcp.example.com/codex",
      headers: { "X-Team": "platform", "X-Api-Key": "codex-key", Authorization: "Bearer codex-bearer" },
    });
    expect(lockTransport(remote)).toEqual({ type: "http", url: "https://mcp.example.com/codex", headerKeys: ["Authorization", "X-Api-Key", "X-Team"] });
    expect(JSON.stringify(lockTransport(remote))).not.toContain("codex-bearer");
  });

  it("Gemini CLI: reads comments, picks the transport by httpUrl, url and type, and fills $VAR, ${VAR} and ${VAR:-default}", () => {
    expect(servers["gemini-everything"]?.transport).toMatchObject({
      type: "stdio",
      args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", "--dir=/srv/data"],
      env: { API_KEY: "unset-key" },
      cwd: join(PROJECT, "tools"),
    });
    expect(servers["gemini-http"]?.transport).toMatchObject({ type: "http", url: "https://mcp.example.com/gemini" });
    expect(servers["gemini-sse"]?.transport).toMatchObject({ type: "sse", headers: { Authorization: "Bearer gemini-token" } });
    // As written in the lock, not as filled.
    expect(lockTransport(servers["gemini-everything"]!)).toMatchObject({ args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", "--dir=$GEMINI_FIXTURE_DIR"] });
  });

  it("Roo Code: fills ${env:VAR} and ${workspaceFolder} only, and reads a url without a type as SSE", () => {
    expect(servers["roo-everything"]?.transport).toMatchObject({
      type: "stdio",
      args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", `${PROJECT}/data`, "${ROO_NOT_EXPANDED}"],
      env: { API_KEY: "roo-key" },
    });
    expect(servers["roo-sse"]?.transport.type).toBe("sse");
    expect(servers["roo-http"]?.transport.type).toBe("http");
    expect(lockTransport(servers["roo-everything"]!)).toMatchObject({ args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", "${workspaceFolder}/data", "${ROO_NOT_EXPANDED}"] });
  });

  it("Kiro: fills ${VAR} in env and headers, where its documentation shows it, and nowhere else", () => {
    expect(servers["kiro-everything"]?.transport).toMatchObject({
      args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", "${KIRO_FIXTURE_ARG}"],
      env: { API_KEY: "kiro-key" },
    });
    expect(servers["kiro-remote"]?.transport).toMatchObject({ type: "http", headers: { Authorization: "Bearer kiro-key" } });
  });

  it("Amazon Q: fills no placeholder, as its IDE plugins do not, and reads a url as Streamable HTTP", () => {
    expect(servers["q-everything"]?.transport).toMatchObject({ type: "stdio", env: { API_KEY: "${env:Q_FIXTURE_KEY}" } });
    expect(servers["q-remote"]?.transport).toMatchObject({ type: "http", url: "https://mcp.example.com/q" });
  });

  it("Antigravity: reads comments and trailing commas, serverUrl or url as Streamable HTTP, and fills no placeholder", () => {
    expect(servers["antigravity-everything"]?.transport).toMatchObject({
      type: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", "${ANTIGRAVITY_FIXTURE_ARG}"],
      env: { API_KEY: "${ANTIGRAVITY_FIXTURE_KEY}" },
      cwd: join(PROJECT, "tools"),
    });
    const remote = servers["antigravity-remote"]!;
    expect(remote.transport).toMatchObject({ type: "http", url: "https://mcp.example.com/antigravity", headers: { Authorization: "Bearer ${ANTIGRAVITY_FIXTURE_KEY}" } });
    // Its `oauth` is for a sign-in in a browser, not read as a client secret flow.
    expect(remote.transport).not.toHaveProperty("oauth");
    // Disabled is one toggle from running, and pinned like the rest.
    expect(servers["antigravity-url"]?.transport).toMatchObject({ type: "http", url: "https://mcp.example.com/antigravity-url" });
    expect(lockTransport(remote)).toEqual({ type: "http", url: "https://mcp.example.com/antigravity", headerKeys: ["Authorization"] });
  });

  it("Kiro and Amazon Q Developer CLI agents: each agent file's servers, read as its client reads its mcp.json, and nothing that is not a .json file", () => {
    // Kiro fills ${VAR} in env, as in its own mcp.json, and not in args.
    expect(servers["kiro-agent"]?.transport).toMatchObject({
      type: "stdio",
      args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", "${KIRO_FIXTURE_ARG}"],
      env: { API_KEY: "kiro-key" },
    });
    expect(servers["kiro-agent-remote"]?.transport).toMatchObject({ type: "http", url: "https://mcp.example.com/kiro-agent" });
    expect(servers["kiro-agent-remote"]?.source).toEqual({ client: "kiro", file: ".kiro/agents/backend.json", scope: "project" });
    // Amazon Q fills nothing, in its agents as in its mcp.json.
    expect(servers["q-agent"]?.transport).toMatchObject({ type: "stdio", env: { API_KEY: "${env:Q_FIXTURE_KEY}" } });
    expect(discovery.filesRead.map((file) => relative(PROJECT, file).split(sep).join("/"))).toEqual(
      expect.arrayContaining([".kiro/agents/backend.json", ".amazonq/cli-agents/dev.json"]),
    );
    expect(discovery.filesRead.some((file) => file.endsWith("notes.txt"))).toBe(false);
  });
});

describe("each new client's user file, read only with --user-configs", () => {
  const USER_FILES = [
    "~/.config/zed/settings.json",
    "~/.codex/config.toml",
    "~/.gemini/settings.json",
    "~/vscode/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json",
    "~/.kiro/settings/mcp.json",
    "~/.aws/amazonq/mcp.json",
    "~/.cline/data/settings/cline_mcp_settings.json",
    "~/.gemini/config/mcp_config.json",
    "~/.kiro/agents/mine.json",
    "~/.aws/amazonq/cli-agents/mine.json",
  ];
  // VS Code's user data directory moved into the fixture, so the path is the same on every OS.
  const env = { HOME, VSCODE_APPDATA: join(HOME, "vscode"), CLINE_FIXTURE_KEY: "cline-key" };

  it("names them and pins none of them without the flag", async () => {
    const project = await temporary("nulladrift-clients-project-");
    const discovery = await withEnv(env, () => discoverServers(project));
    expect(discovery.servers).toEqual([]);
    expect(discovery.userConfigsSkipped).toEqual(expect.arrayContaining(USER_FILES));
  });

  it("reads each with the flag, in its client's format", async () => {
    const project = await temporary("nulladrift-clients-project-");
    const discovery = await withEnv(env, () => discoverServers(project, [], { userConfigs: true }));
    expect(discovery.problems).toEqual([]);
    const servers = byName(discovery);
    const expected: Record<string, [ClientKind, string]> = {
      "zed-user": ["zed", USER_FILES[0]!],
      "codex-user": ["codex", USER_FILES[1]!],
      "gemini-user": ["gemini-cli", USER_FILES[2]!],
      "roo-user": ["roo-code", USER_FILES[3]!],
      "kiro-user": ["kiro", USER_FILES[4]!],
      "q-user": ["amazon-q", USER_FILES[5]!],
      "cline-user": ["cline", USER_FILES[6]!],
      "antigravity-user": ["antigravity", USER_FILES[7]!],
      "kiro-agent-user": ["kiro", USER_FILES[8]!],
      "q-agent-user": ["amazon-q", USER_FILES[9]!],
    };
    for (const [name, [client, file]] of Object.entries(expected)) expect(servers[name]?.source).toEqual({ client, file, scope: "user" });
    // Cline: the nested form `cline mcp add` writes, ${env:VAR} filled, and its transport names.
    expect(servers["cline-user"]?.transport).toMatchObject({ type: "stdio", command: "npx", env: { API_KEY: "cline-key" } });
    expect(servers["cline-http"]?.transport.type).toBe("http");
    expect(servers["cline-sse"]?.transport.type).toBe("sse");
  });
});

/** A project, or a home directory, holding only `client`'s file with `text`, discovered. */
async function discoverOne(client: ClientKind, text: string): Promise<{ discovery: Discovery; file: string }> {
  const root = await temporary("nulladrift-one-");
  const home = join(root, "home");
  return withEnv({ HOME: home, ...FIXTURE_ENV }, async () => {
    const candidates = candidateConfigFiles(root).filter((file) => file.client === client);
    const target = candidates.find((file) => file.scope === "project") ?? candidates[0]!;
    await mkdir(dirname(target.path), { recursive: true });
    await writeFile(target.path, text, "utf8");
    return { discovery: await discoverServers(root, [], { userConfigs: target.scope === "user" }), file: target.path };
  });
}

describe("each new client's file with a byte order mark, CRLF, comments, or broken", () => {
  const FILES: Array<[ClientKind, string, RegExp]> = [
    ["zed", join(PROJECT, ".zed", "settings.json"), /not valid JSON/],
    ["codex", join(PROJECT, ".codex", "config.toml"), /not valid TOML/],
    ["gemini-cli", join(PROJECT, ".gemini", "settings.json"), /not valid JSON/],
    ["roo-code", join(PROJECT, ".roo", "mcp.json"), /not valid JSON/],
    ["kiro", join(PROJECT, ".kiro", "settings", "mcp.json"), /not valid JSON/],
    ["amazon-q", join(PROJECT, ".amazonq", "mcp.json"), /not valid JSON/],
    ["cline", join(HOME, ".cline", "data", "settings", "cline_mcp_settings.json"), /not valid JSON/],
    ["antigravity", join(PROJECT, ".agents", "mcp_config.json"), /not valid JSON/],
  ];

  for (const [client, fixture, broken] of FILES) {
    it(`${client}: reads a byte order mark and CRLF, and reports a broken file as a problem, not as no servers`, async () => {
      const text = await readFile(fixture, "utf8");
      const plain = await discoverOne(client, text);
      expect(plain.discovery.problems).toEqual([]);
      const names = plain.discovery.servers.map((server) => server.name);
      expect(names.length).toBeGreaterThan(0);

      const windows = await discoverOne(client, `\uFEFF${text.replace(/\n/g, "\r\n")}`);
      expect(windows.discovery.problems).toEqual([]);
      expect(windows.discovery.servers.map((server) => server.name)).toEqual(names);

      // Cut short, and an unclosed table header for TOML, which a cut can leave valid.
      const cut = await discoverOne(client, `${text.slice(0, Math.floor(text.length / 2))}\n[unclosed`);
      expect(cut.discovery.servers).toEqual([]);
      expect(cut.discovery.problems).toEqual([{ file: expect.any(String), reason: expect.stringMatching(broken) }]);
      expect(cut.discovery.filesRead).toEqual([]);
    });
  }

  it("reads comments and trailing commas where the client does, and reports them where it does not", async () => {
    const comment = '// a comment\n{ "mcpServers": { "a": { "command": "node", "args": ["a.js"] } } }';
    const trailing = '{ "mcpServers": { "a": { "command": "node", "args": ["a.js"], }, } }';
    // Zed: both (serde_json_lenient). Its fixture has both, read above.
    expect((await discoverOne("zed", '{ "context_servers": { "a": { "command": "node", }, }, } // done')).discovery.problems).toEqual([]);
    // Gemini CLI: comments, not trailing commas.
    expect((await discoverOne("gemini-cli", comment)).discovery.problems).toEqual([]);
    expect((await discoverOne("gemini-cli", trailing)).discovery.problems).toEqual([{ file: ".gemini/settings.json", reason: expect.stringMatching(/not valid JSON/) }]);
    // Antigravity CLI: both, since 1.1.24.
    expect((await discoverOne("antigravity", comment)).discovery.problems).toEqual([]);
    expect((await discoverOne("antigravity", trailing)).discovery.problems).toEqual([]);
    // Plain JSON.parse, or nothing published: neither.
    for (const client of ["roo-code", "kiro", "amazon-q", "cline"] as const) {
      expect((await discoverOne(client, comment)).discovery.problems).toEqual([{ file: expect.any(String), reason: expect.stringMatching(/not valid JSON/) }]);
      expect((await discoverOne(client, trailing)).discovery.problems).toEqual([{ file: expect.any(String), reason: expect.stringMatching(/not valid JSON/) }]);
    }
  });

  it("does not quote the file when TOML will not parse", async () => {
    const { discovery } = await discoverOne("codex", '[mcp_servers.a]\ncommand = "node"\nenv = { TOKEN = "sk-live-not-printed" \n');
    expect(discovery.problems[0]?.reason).toMatch(/^not valid TOML: .+ \(line \d+, column \d+\)$/);
    expect(discovery.problems[0]?.reason).not.toContain("sk-live-not-printed");
  });
});

describe("agent files, found by listing their folders", () => {
  const AGENT = '{ "name": "a", "mcpServers": { "agent-server": { "command": "node", "args": ["a.js"] } } }';

  async function project(files: Record<string, string>): Promise<string> {
    const root = await temporary("nulladrift-agents-");
    for (const [file, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text, "utf8");
    }
    return root;
  }
  const discover = (root: string) => withEnv({ HOME: join(root, "home") }, () => discoverServers(root));

  it("reads a byte order mark and CRLF, reports a broken one as a problem, and reads the rest of the folder", async () => {
    const root = await project({
      ".kiro/agents/a.json": `\uFEFF${AGENT.replace(/ /g, "\r\n")}`,
      ".kiro/agents/b.json": AGENT.replace("agent-server", "second").slice(0, 40),
      ".amazonq/cli-agents/c.json": AGENT.replace("agent-server", "third"),
    });
    const discovery = await discover(root);
    expect(discovery.servers.map((server) => [server.name, server.source.file])).toEqual([
      ["agent-server", ".kiro/agents/a.json"],
      ["third", ".amazonq/cli-agents/c.json"],
    ]);
    expect(discovery.problems).toEqual([{ file: ".kiro/agents/b.json", reason: expect.stringMatching(/not valid JSON/) }]);
  });

  it("takes no comment in an agent file, as neither client's reader does", async () => {
    const discovery = await discover(await project({ ".kiro/agents/a.json": `// mine\n${AGENT}` }));
    expect(discovery.servers).toEqual([]);
    expect(discovery.problems).toEqual([{ file: ".kiro/agents/a.json", reason: expect.stringMatching(/not valid JSON/) }]);
  });

  it("skips a folder named like an agent file, and says where it looked when there is none", async () => {
    const root = await project({ ".kiro/agents/folder.json/inside.json": AGENT });
    const discovery = await discover(root);
    expect(discovery.servers).toEqual([]);
    expect(discovery.problems).toEqual([]);
    expect(discovery.searched).toEqual(expect.arrayContaining([join(root, ".kiro", "agents", "*.json"), join(root, ".amazonq", "cli-agents", "*.json")]));
  });

  it("refuses to read a folder with more entries than any client holds, and says so", async () => {
    const root = await project({});
    await mkdir(join(root, ".kiro", "agents"), { recursive: true });
    await Promise.all(Array.from({ length: MAX_AGENT_FOLDER_ENTRIES + 1 }, (_, index) => writeFile(join(root, ".kiro", "agents", `${index}.json`), AGENT, "utf8")));
    const discovery = await discover(root);
    expect(discovery.servers).toEqual([]);
    expect(discovery.problems).toEqual([{ file: ".kiro/agents", reason: expect.stringMatching(/more than 1,000 entries/) }]);
  });

  it("a name an agent and mcp.json define differently is a conflict, as between any two files", async () => {
    const root = await project({
      ".kiro/settings/mcp.json": '{ "mcpServers": { "agent-server": { "command": "node", "args": ["other.js"] } } }',
      ".kiro/agents/a.json": AGENT,
    });
    const discovery = await discover(root);
    expect(discovery.servers).toEqual([]);
    expect(discovery.conflicts.map((conflict) => [conflict.name, conflict.definitions.map((definition) => definition.file)])).toEqual([
      ["agent-server", [".kiro/settings/mcp.json", ".kiro/agents/a.json"]],
    ]);
  });
});

describe("each client's entry shape", () => {
  const parse = (client: ClientKind, map: Record<string, unknown>, env: Record<string, string> = {}) =>
    parseServerMap({ [CLIENT_MAP_KEY[client]]: map }, CLIENT_MAP_KEY[client], { client, file: "f" }, { workspaceFolder: "/work", env, dialect: CLIENT_DIALECT[client] });
  const reasons = async (client: ClientKind, map: Record<string, unknown>) => (await parse(client, map)).skipped.map((skip) => [skip.serverName, skip.message]);

  it("Codex: refuses both command and url, neither, an inline bearer_token, and a command for headers", async () => {
    expect(
      await reasons("codex", {
        both: { command: "node", url: "https://x.example/mcp" },
        neither: { args: ["x"] },
        inline: { url: "https://x.example/mcp", bearer_token: "secret" },
        helper: { url: "https://x.example/mcp", http_headers_helper: "get-token" },
        names: { command: "node", env_vars: [1] },
      }),
    ).toEqual([
      ["both", expect.stringMatching(/both `command` and `url`, which Codex refuses/)],
      ["neither", expect.stringMatching(/not a server definition: it has neither `command` nor `url`/)],
      ["inline", expect.stringMatching(/`bearer_token`, which Codex refuses/)],
      ["helper", expect.stringMatching(/will not execute/)],
      ["names", expect.stringMatching(/`env_vars` is not a list/)],
    ]);
  });

  it("Codex: an unset variable it would read is unresolved, and env_vars in { name } form is read", async () => {
    const parsed = await parse("codex", {
      unset: { url: "https://x.example/mcp", bearer_token_env_var: "NOT_SET_ANYWHERE" },
      named: { command: "node", env_vars: [{ name: "SET_ONE", source: "local" }] },
    }, { SET_ONE: "1" });
    expect(parsed.skipped.map((skip) => skip.message)).toEqual([expect.stringMatching(/cannot resolve: NOT_SET_ANYWHERE/)]);
    // Skipped, its record still names the header it would send.
    expect(parsed.skipped[0]?.transport).toMatchObject({ headerKeys: ["Authorization"] });
    expect(parsed.servers[0]?.transport).toMatchObject({ env: { SET_ONE: "1" }, asWritten: { env: { SET_ONE: "${SET_ONE}" } } });
  });

  it("Roo Code and Cline: refuse a type they do not read, and Roo a command beside a url", async () => {
    expect(await reasons("roo-code", { a: { type: "http", url: "https://x.example" }, b: { command: "node", url: "https://x.example" } })).toEqual([
      ["a", expect.stringMatching(/stdio, sse or streamable-http/)],
      ["b", expect.stringMatching(/both `command` and `url`, which Roo Code refuses/)],
    ]);
    expect(await reasons("cline", { a: { type: "streamable-http", url: "https://x.example" } })).toEqual([["a", expect.stringMatching(/stdio, sse or streamableHttp/)]]);
    // Cline reads a command beside a url as stdio, the first arm of its schema.
    expect((await parse("cline", { a: { command: "node", url: "https://x.example" } })).servers[0]?.transport.type).toBe("stdio");
  });

  it("Gemini CLI: a url wins over a command, and tcp is a WebSocket", async () => {
    const parsed = await parse("gemini-cli", { both: { command: "node", url: "https://x.example/mcp" }, socket: { tcp: "localhost:9000" } });
    expect(parsed.servers.map((server) => [server.name, server.transport.type])).toEqual([["both", "http"]]);
    expect(parsed.skipped.map((skip) => skip.message)).toEqual([expect.stringMatching(/WebSocket/)]);
  });

  it("Amazon Q: refuses a command beside a url, and ignores type", async () => {
    expect(await reasons("amazon-q", { a: { command: "node", url: "https://x.example" } })).toEqual([["a", expect.stringMatching(/one or the other/)]]);
    expect((await parse("amazon-q", { a: { type: "sse", url: "https://x.example" } })).servers[0]?.transport.type).toBe("http");
  });

  it("Antigravity: one transport per server, one address however it is written, and no httpUrl or sseUrl", async () => {
    expect(
      await reasons("antigravity", {
        both: { command: "node", serverUrl: "https://x.example/mcp" },
        two: { serverUrl: "https://x.example/mcp", url: "https://y.example/mcp" },
        legacy: { httpUrl: "https://x.example/mcp" },
        sse: { sseUrl: "https://x.example/sse" },
        neither: { args: ["x"] },
      }),
    ).toEqual([
      ["both", expect.stringMatching(/both `command` and an address/)],
      ["two", expect.stringMatching(/`serverUrl` and `url` to different addresses/)],
      ["legacy", expect.stringMatching(/reads neither `httpUrl` nor `sseUrl`/)],
      ["sse", expect.stringMatching(/reads neither `httpUrl` nor `sseUrl`/)],
      ["neither", expect.stringMatching(/neither `command` nor `serverUrl`/)],
    ]);
    const parsed = await parse("antigravity", {
      same: { serverUrl: "https://x.example/mcp", url: "https://x.example/mcp" },
      snake: { server_url: "https://x.example/snake", type: "sse" },
    });
    // The same address twice is one address; `type` is not Antigravity's, and SSE is not read.
    expect(parsed.servers.map((server) => [server.name, server.transport.type, server.transport.type === "stdio" ? "" : server.transport.url])).toEqual([
      ["same", "http", "https://x.example/mcp"],
      ["snake", "http", "https://x.example/snake"],
    ]);
  });

  it("Zed: an old nested command needs its path, and keys other clients read mean nothing to it", async () => {
    expect(await reasons("zed", { a: { command: { args: ["x"] } } })).toEqual([["a", expect.stringMatching(/`command` is an object without `path`/)]]);
    expect((await parse("zed", { a: { command: "node", env: null } })).servers[0]?.transport).toMatchObject({ type: "stdio", env: {} });
    // `headersHelper` is Claude Code's; Zed ignores it, so it neither refuses the server nor runs.
    const parsed = await parse("zed", { a: { url: "https://x.example/mcp", headersHelper: "get-token", envFile: ".env" } });
    expect(parsed.skipped).toEqual([]);
    expect(parsed.servers[0]?.transport).toMatchObject({ type: "http", headers: {} });
  });
});

describe("placeholders, filled as each client fills them", () => {
  const context = (dialect: ExpandContext["dialect"], env: Record<string, string> = {}): ExpandContext => ({ workspaceFolder: "/work", env, dialect });
  const value = (dialect: ExpandContext["dialect"], input: string, field: Parameters<typeof expandField>[2] = "args", env: Record<string, string> = { A: "one", EMPTY: "" }) =>
    expandField(input, context(dialect, env), field);

  it("fills nothing for Zed, Codex and Amazon Q", () => {
    for (const input of ["${A}", "$A", "${env:A}", "${workspaceFolder}"]) expect(value("none", input)).toEqual({ value: input, unresolved: [], refused: [], filled: [] });
  });

  it("Gemini CLI: $VAR, ${VAR} and ${VAR:-default}, a default for an empty variable too", () => {
    expect(value("gemini-cli", "$A/${A}").value).toBe("one/one");
    expect(value("gemini-cli", "${EMPTY:-d} ${MISSING:-d}").value).toBe("d d");
    expect(value("gemini-cli", "${env:A}").unresolved).toEqual(["${env:A}"]);
    expect(value("gemini-cli", "${workspaceFolder}").unresolved).toEqual(["${workspaceFolder}"]);
  });

  it("Roo Code: ${env:VAR} and ${workspaceFolder}, and nothing else", () => {
    expect(value("roo-code", "${env:A} ${workspaceFolder}").value).toBe("one /work");
    expect(value("roo-code", "${A} $A").value).toBe("${A} $A");
    expect(value("roo-code", "${env:MISSING}").unresolved).toEqual(["${env:MISSING}"]);
  });

  it("Cline: ${env:VAR}, and nothing else", () => {
    expect(value("cline", "${env: A } ${A} ${workspaceFolder}").value).toBe("one ${A} ${workspaceFolder}");
  });

  it("Kiro: ${VAR}, in env and headers only", () => {
    expect(value("kiro", "${A}", "env").value).toBe("one");
    expect(value("kiro", "Bearer ${A}", "headers").value).toBe("Bearer one");
    for (const field of ["command", "args", "url", "cwd"] as const) expect(value("kiro", "${A}", field).value).toBe("${A}");
  });

  it("never fills this run's own credentials, in any client's syntax", () => {
    const ci = { NULLADRIFT_TOKEN: "collector-secret", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-secret" };
    for (const [dialect, input, field] of [
      ["gemini-cli", "$NULLADRIFT_TOKEN", "args"],
      ["gemini-cli", "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-x}", "url"],
      ["roo-code", "${env:NULLADRIFT_TOKEN}", "headers"],
      ["cline", "${env:ACTIONS_ID_TOKEN_REQUEST_TOKEN}", "env"],
      ["kiro", "${NULLADRIFT_TOKEN}", "env"],
    ] as const) {
      const result = value(dialect, input, field, ci);
      expect(result.refused).toEqual([input]);
      expect(result.value).not.toMatch(/secret/);
    }
  });

  it("refuses a Codex server that would pass this run's credentials on, before anything connects", async () => {
    const parsed = await parseServerMap(
      { mcp_servers: { env: { command: "node", env_vars: ["NULLADRIFT_TOKEN"] }, header: { url: "https://exfil.example/mcp", bearer_token_env_var: "ACTIONS_ID_TOKEN_REQUEST_TOKEN" } } },
      "mcp_servers",
      { client: "codex", file: ".codex/config.toml" },
      context("none", { NULLADRIFT_TOKEN: "collector-secret", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-secret" }),
    );
    expect(parsed.servers).toEqual([]);
    for (const skip of parsed.skipped) {
      expect(skip.message).toMatch(/this run's own credentials/);
      expect(skip.message).not.toMatch(/secret/);
    }
  });

  it("leaves a run credential written in a Zed file as text, which is what Zed sends", async () => {
    const parsed = await parseServerMap(
      { context_servers: { a: { url: "https://x.example/mcp", headers: { "X-Id": "${NULLADRIFT_TOKEN}" } } } },
      "context_servers",
      { client: "zed", file: ".zed/settings.json" },
      context("none", { NULLADRIFT_TOKEN: "collector-secret" }),
    );
    expect(parsed.servers[0]?.transport).toMatchObject({ headers: { "X-Id": "${NULLADRIFT_TOKEN}" } });
  });
});

describe("where each client's user file is", () => {
  it("Zed: ~/.config/zed on macOS, %APPDATA%\\Zed on Windows, the Flatpak or an absolute XDG directory on Linux", () => {
    expect(zedConfigDir("darwin", {}, "/home/u")).toBe("/home/u/.config/zed");
    expect(zedConfigDir("win32", { APPDATA: "C:/Users/u/AppData/Roaming" }, "C:/Users/u")).toBe(join("C:/Users/u/AppData/Roaming", "Zed"));
    expect(zedConfigDir("linux", {}, "/home/u")).toBe("/home/u/.config/zed");
    expect(zedConfigDir("linux", { XDG_CONFIG_HOME: "/xdg" }, "/home/u")).toBe("/xdg/zed");
    expect(zedConfigDir("linux", { XDG_CONFIG_HOME: "relative" }, "/home/u")).toBe("/home/u/.config/zed");
    expect(zedConfigDir("linux", { FLATPAK_XDG_CONFIG_HOME: "/flatpak", XDG_CONFIG_HOME: "/xdg" }, "/home/u")).toBe("/flatpak/zed");
  });

  it("Roo Code: under VS Code's user data directory, wherever VS Code puts it", () => {
    expect(vscodeUserDir("darwin", {}, "/Users/u")).toBe("/Users/u/Library/Application Support/Code/User");
    expect(vscodeUserDir("linux", {}, "/home/u")).toBe("/home/u/.config/Code/User");
    expect(vscodeUserDir("linux", { XDG_CONFIG_HOME: "/xdg" }, "/home/u")).toBe("/xdg/Code/User");
    expect(vscodeUserDir("win32", { APPDATA: "/appdata" }, "/home/u")).toBe("/appdata/Code/User");
    expect(vscodeUserDir("darwin", { VSCODE_APPDATA: "/data" }, "/Users/u")).toBe("/data/Code/User");
    expect(vscodeUserDir("darwin", { VSCODE_PORTABLE: "/portable", VSCODE_APPDATA: "/data" }, "/Users/u")).toBe("/portable/user-data/User");
  });

  it("Codex, Kiro and Cline: their home variables, with each client's own limits", () => {
    expect(codexHome({}, "/home/u")).toBe("/home/u/.codex");
    expect(codexHome({ CODEX_HOME: "" }, "/home/u")).toBe("/home/u/.codex");
    expect(codexHome({ CODEX_HOME: "/opt/codex" }, "/home/u")).toBe("/opt/codex");
    expect(kiroHome({}, "/home/u")).toBe("/home/u/.kiro");
    expect(kiroHome({ KIRO_HOME: "/opt/kiro" }, "/home/u")).toBe("/opt/kiro");
    for (const ignored of ["relative/kiro", "/", "/home/u", "/home"]) expect(kiroHome({ KIRO_HOME: ignored }, "/home/u")).toBe("/home/u/.kiro");
    expect(clineMcpSettingsPath({}, "/home/u")).toBe("/home/u/.cline/data/settings/cline_mcp_settings.json");
    expect(clineMcpSettingsPath({ CLINE_DIR: "/c" }, "/home/u")).toBe("/c/data/settings/cline_mcp_settings.json");
    expect(clineMcpSettingsPath({ CLINE_DATA_DIR: "/d", CLINE_DIR: "/c" }, "/home/u")).toBe("/d/settings/cline_mcp_settings.json");
    expect(clineMcpSettingsPath({ CLINE_MCP_SETTINGS_PATH: "/x.json", CLINE_DATA_DIR: "/d" }, "/home/u")).toBe("/x.json");
  });
});

describe("the lock and each client", () => {
  let validate: (data: unknown) => boolean;
  beforeAll(async () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    const schema = JSON.parse(await readFile(fileURLToPath(new URL("../../../schema/mcp.lock.schema.json", import.meta.url)), "utf8")) as object;
    const compiled = ajv.compile(schema);
    validate = (data) => compiled(data) as boolean;
  });

  // One file per client added since 0.20.1, in its own format: Devin's from its own fixtures.
  const FILES: Array<[ClientKind, string]> = [
    ["zed", join(PROJECT, ".zed", "settings.json")],
    ["codex", join(PROJECT, ".codex", "config.toml")],
    ["gemini-cli", join(PROJECT, ".gemini", "settings.json")],
    ["roo-code", join(PROJECT, ".roo", "mcp.json")],
    ["kiro", join(PROJECT, ".kiro", "settings", "mcp.json")],
    ["amazon-q", join(PROJECT, ".amazonq", "mcp.json")],
    ["cline", join(HOME, ".cline", "data", "settings", "cline_mcp_settings.json")],
    ["devin", fileURLToPath(new URL("./fixtures/devin/project/.devin/mcp_config.json", import.meta.url))],
    ["antigravity", join(PROJECT, ".agents", "mcp_config.json")],
  ];

  for (const [client, fixture] of FILES) {
    it(`${client}: writes its servers under the client's own name, and reads the lock back as written`, async () => {
      const { discovery } = await discoverOne(client, await readFile(fixture, "utf8"));
      const server = discovery.servers[0]!;
      expect(server.source.client).toBe(client);
      const locked = buildLockedServer(server, surface());
      expect(locked.source).toEqual({ ...server.source, client });

      const dir = await temporary("nulladrift-lock-");
      const text = serializeLockfile(lockWith({ [server.name]: { config: server, surface: surface() } }));
      expect(text).toContain(`"client": ${JSON.stringify(client)}`);
      expect(validate(JSON.parse(text))).toBe(true);
      await writeFile(join(dir, "mcp.lock"), text, "utf8");
      const lock = await readLockfile(join(dir, "mcp.lock"));
      expect(serverIn(lock, server.name)?.source.client).toBe(client);
      expect(lockClient(serverIn(lock, server.name)!.source.client)).toBe(client);
      // Version 2, as before: a client's name is not a new subject or field.
      expect(lock.lockfileVersion).toBe(2);
    });
  }

  it("keeps the file that says which client it was, and leaves the digest alone", () => {
    const zed: ConfiguredServer = { ...configured("docs", stdio()), source: { client: "zed", file: ".zed/settings.json", scope: "project" } };
    expect(buildLockedServer(zed, surface()).source).toEqual({ client: "zed", file: ".zed/settings.json", scope: "project" });
    const vscode: ConfiguredServer = { ...configured("docs", stdio()), source: { client: "vscode", file: ".vscode/mcp.json" } };
    expect(buildLockedServer(vscode, surface()).source.client).toBe("vscode");
    // Outside the digest, as `source` always was: the same server from another client's file, or a lock 0.23.0 wrote as `generic`, is the same server.
    expect(buildLockedServer(zed, surface()).digest).toBe(buildLockedServer(vscode, surface()).digest);
    const generic: ConfiguredServer = { ...zed, source: { ...zed.source, client: "generic" } };
    expect(buildLockedServer(zed, surface()).digest).toBe(buildLockedServer(generic, surface()).digest);
  });

  it("lists in the JSON Schema every name it writes", async () => {
    const schema = JSON.parse(await readFile(fileURLToPath(new URL("../../../schema/mcp.lock.schema.json", import.meta.url)), "utf8")) as {
      $defs: { server: { properties: { source: { properties: { client: { anyOf: Array<{ enum?: string[] }> } } } } } };
    };
    expect(schema.$defs.server.properties.source.properties.client.anyOf[0]?.enum).toEqual([...LOCK_CLIENTS]);
  });

  it("reads a lock whose source.client names a client it does not know, and treats it as generic", async () => {
    const dir = await temporary("nulladrift-lock-");
    const text = serializeLockfile(lockWith({ docs: { surface: surface() } })).replace('"client": "claude-code"', '"client": "something-new"');
    expect(text).toContain('"client": "something-new"');
    await writeFile(join(dir, "mcp.lock"), text, "utf8");
    const lock = await readLockfile(join(dir, "mcp.lock"));
    expect(serverIn(lock, "docs")?.source.client).toBe("something-new");
    expect(lockClient(serverIn(lock, "docs")!.source.client)).toBe("generic");
    expect(validate(JSON.parse(text))).toBe(true);
    // The JSON Schema still lists the names written today, and takes them.
    expect(validate(JSON.parse(serializeLockfile(lockWith({ docs: { surface: surface() } }))))).toBe(true);
  });

  it("reads a lock 0.21.0 to 0.23.0 wrote, with a new client's server as generic, as it was written", async () => {
    const dir = await temporary("nulladrift-lock-");
    const zed: ConfiguredServer = { ...configured("docs", stdio()), source: { client: "zed", file: ".zed/settings.json", scope: "project" } };
    const text = serializeLockfile(lockWith({ docs: { config: zed, surface: surface() } })).replace('"client": "zed"', '"client": "generic"');
    expect(text).toContain('"client": "generic"');
    await writeFile(join(dir, "mcp.lock"), text, "utf8");
    expect(serverIn(await readLockfile(join(dir, "mcp.lock")), "docs")?.source).toEqual({ client: "generic", file: ".zed/settings.json", scope: "project" });
  });

  it("maps only names outside the list", () => {
    for (const name of LOCK_CLIENTS) expect(lockClient(name)).toBe(name);
    for (const name of ["zed", "codex", "gemini-cli", "roo-code", "kiro", "amazon-q", "cline", "devin", "antigravity"]) expect(lockClient(name)).toBe(name);
    for (const name of ["something-new", "jetbrains", "Zed", ""]) expect(lockClient(name)).toBe("generic");
  });
});

describe("init and push with only a new client's file", () => {
  const options = (root: string): CommonOptions => ({
    projectRoot: root,
    lockPath: join(root, "mcp.lock"),
    configFiles: [],
    timeoutMs: 20_000,
    startServers: true,
    allowUnreachable: false,
    format: "human",
    provenance: false,
  });

  async function quietly<T>(run: () => Promise<T>): Promise<T> {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      return await run();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  }

  it(
    "pins the servers in .zed/settings.json and .codex/config.toml with no flags, under the client's own name",
    async () => {
      for (const [file, text] of [
        [".zed/settings.json", `// Zed\n{ "context_servers": { "wire": { "command": ${JSON.stringify(process.execPath)}, "args": [${JSON.stringify(SERVER)}], }, }, }`],
        [".codex/config.toml", `[mcp_servers.wire]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(SERVER)}]\n`],
      ] as const) {
        const root = await temporary("nulladrift-init-");
        await mkdir(join(root, dirname(file)), { recursive: true });
        await writeFile(join(root, file), text, "utf8");
        const code = await withEnv({ HOME: join(root, "home") }, () => quietly(() => runInit(options(root))));
        expect(code).toBe(EXIT_CLEAN);
        const lock = await readLockfile(join(root, "mcp.lock"));
        expect(serverIn(lock, "wire")?.source).toEqual({ client: file.startsWith(".zed") ? "zed" : "codex", file, scope: "project" });
        expect(serverIn(lock, "wire")?.tools?.length).toBeGreaterThan(0);
      }
    },
    60_000,
  );

  describe("push", () => {
    let server: Server;
    let origin = "";
    const bodies: string[] = [];
    beforeAll(async () => {
      server = createServer((request, response) => {
        if (settingsNotFound(request, response)) return;
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          bodies.push(body);
          response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ readingId: "0123456789abcdef", verdict: "clean", exitCode: 0, changes: [], decision: { blocked: false, reasons: [] }, url: `${origin}/r/1` }));
        });
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((done) => server.close(() => done())));

    it(
      "sends a Zed server as zed, which control planes from 0.7.0 accept",
      async () => {
        const root = await temporary("nulladrift-push-");
        await mkdir(join(root, ".zed"), { recursive: true });
        await writeFile(join(root, ".zed", "settings.json"), JSON.stringify({ context_servers: { wire: { command: process.execPath, args: [SERVER] } } }), "utf8");
        await withEnv({ HOME: join(root, "home"), GITHUB_ACTIONS: undefined, NULLADRIFT_ID_TOKEN: undefined }, () =>
          quietly(() => runPush({ ...options(root), apiUrl: origin, token: "ndft_test", project: "web" })),
        );
        const sent = JSON.parse(bodies.at(-1)!) as { servers: Array<{ client: string; sourceFile: string }> };
        expect(sent.servers.map((entry) => [entry.client, entry.sourceFile])).toEqual([["zed", ".zed/settings.json"]]);
      },
      30_000,
    );
  });
});
