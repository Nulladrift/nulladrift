/**
 * `push` sends plugins (DESIGN-PLUGIN-PINS.md, phase 3), with marketplaces in local git
 * repositories and a stand-in control plane on this machine.
 *
 * Each pinned plugin goes in `plugins`, with its lock entry as the surface, and each one that could
 * not be pinned in `unreachablePlugins`, never in `servers` or `unreachable`. Both lists are sent,
 * empty for a project with no plugin, so the control plane can tell its last plugin removed. A
 * control plane before 0.8.0 drops both lists unread, so it is told apart by its answer: no
 * `plugins` in it, or, for a reading of plugins alone, a refusal as empty.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runInit } from "../src/commands/init";
import type { CommonOptions } from "../src/commands/options";
import { runPush } from "../src/commands/push";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE } from "../src/lib/exit";
import { catalogue, commit, fileUrl, repository, settings } from "./plugin-fixtures";
import { settingsNotFound } from "./helpers";

const WIRE = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
const TIMEOUT = 30_000;
const KEY = "plugin:formatter@acme-tools";
const RUNNER = "plugin:runner@acme-tools";

interface Received {
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

interface SentBody {
  servers: Array<{ name: string }>;
  unreachable: Array<{ server: string; reason: string }>;
  plugins?: Array<{ name: string; client: string; sourceFile: string; digest: string; surface: unknown }>;
  unreachablePlugins?: Array<{ plugin: string; reason: string; file?: true }>;
}

let server: Server;
let origin = "";
const received: Received[] = [];
let answer: { status: number; body: unknown } = { status: 201, body: {} };

let base: string;
let root: string;
let market: string;
const saved: Record<string, string | undefined> = {};
const ENV = ["NULLADRIFT_TEST_LOCAL_SOURCES", "HOME", "GITHUB_TOKEN", "GH_TOKEN", "GITHUB_ACTIONS", "ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "NULLADRIFT_ID_TOKEN", "NULLADRIFT_BUILD_AUDIENCE"];

/** What a control plane answers, with or without the `plugins` count 0.8.0 adds. */
function verdict(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { readingId: "0123456789abcdef", verdict: "clean", exitCode: 0, changes: [], decision: { blocked: false, reasons: [] }, url: `${origin}/r/1`, ...extra };
}

beforeAll(async () => {
  for (const name of ENV) saved[name] = process.env[name];
  process.env["NULLADRIFT_TEST_LOCAL_SOURCES"] = "1";
  for (const name of ENV.slice(2)) delete process.env[name];

  server = createServer((request, response) => {
    if (settingsNotFound(request, response)) return;
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname === "/token") {
        // GitHub's endpoint, answering with a "token" that just says what it was minted for.
        return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ value: `minted-for:${url.searchParams.get("audience")}` }));
      }
      received.push({ body, headers: request.headers });
      response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "nulladrift-push-plugins-")));
  root = join(base, "project");
  market = join(base, "market");
  process.env["HOME"] = join(base, "home");
  received.length = 0;
  answer = { status: 201, body: verdict({ plugins: { recorded: 1 } }) };
  await repository(root, { "README.md": "the project\n" });
  await repository(market, {
    ".claude-plugin/marketplace.json": catalogue("acme-tools", [
      { name: "formatter", source: "./plugins/formatter", description: "Formats code" },
      { name: "runner", source: { source: "command", command: "acme-tool plugin-path" } },
    ]),
    "plugins/formatter/.claude-plugin/plugin.json": JSON.stringify({ name: "formatter", version: "2.0.0" }),
    "plugins/formatter/skills/format/SKILL.md": "---\nname: format\n---\nFormat the files the user names.\n",
  });
});

afterEach(async () => {
  for (const name of ENV.slice(4)) delete process.env[name];
  await rm(base, { recursive: true, force: true });
});

function options(): CommonOptions {
  return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: TIMEOUT, startServers: true, allowUnreachable: false, format: "human", provenance: false };
}

const push = () => runPush({ ...options(), apiUrl: origin, token: "ndft_test", project: "web" });

async function enable(plugins: Record<string, boolean>): Promise<void> {
  await settings(root, { extraKnownMarketplaces: { "acme-tools": { source: { source: "git", url: fileUrl(market) } } }, enabledPlugins: plugins });
}

async function withServer(): Promise<void> {
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { wire: { command: process.execPath, args: [WIRE] } } }), "utf8");
}

/** Runs a command with stdout and stderr captured, colour removed. */
async function captured<T>(run: () => Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (out.push(String(chunk)), true));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (err.push(String(chunk)), true));
  try {
    const result = await run();
    // eslint-disable-next-line no-control-regex -- colour codes start with ESC, which is what is being removed
    const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
    return { result, stdout: plain(out.join("")), stderr: plain(err.join("")) };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

const sent = (): SentBody => {
  expect(received).toHaveLength(1);
  return JSON.parse(received[0]!.body) as SentBody;
};

describe("push with plugins", () => {
  it(
    "sends each pinned plugin with its lock entry as the surface, beside the servers, and signs those bytes",
    async () => {
      await withServer();
      await enable({ "formatter@acme-tools": true });
      expect((await captured(() => runInit(options()))).result).toBe(EXIT_CLEAN);
      const lock = JSON.parse(await readFile(join(root, "mcp.lock"), "utf8")) as { subjects: Record<string, { digest: string }> };
      Object.assign(process.env, {
        GITHUB_ACTIONS: "true",
        ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/token?api-version=2.0`,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-request-token",
      });

      const run = await captured(push);
      expect(run.result).toBe(EXIT_CLEAN);
      const body = sent();
      expect(body.servers.map((entry) => entry.name)).toEqual(["wire"]);
      expect(body.unreachable).toEqual([]);
      expect(body.plugins).toEqual([{ name: KEY, client: "claude-code", sourceFile: ".claude/settings.json", digest: lock.subjects[KEY]!.digest, surface: lock.subjects[KEY] }]);
      expect(body.unreachablePlugins).toEqual([]);
      // The reading token is still minted for exactly the bytes that arrived.
      const digest = createHash("sha256").update(received[0]!.body).digest("hex");
      expect(received[0]!.headers["nulladrift-reading-token"]).toBe(`minted-for:${origin}#sha256:${digest}`);
      expect(run.stdout).toContain("· web · 1 server(s) and 1 plugin(s) · reading 01234567");
      expect(run.stderr).not.toContain("does not record plugins");
    },
    TIMEOUT,
  );

  it(
    "sends a Codex plugin under Codex's name, as the lock writes it",
    async () => {
      await commit(root, {
        ".agents/plugins/marketplace.json": catalogue("team-tools", [
          { name: "review", source: { source: "local", path: "./plugins/review" }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" },
        ]),
        "plugins/review/.codex-plugin/plugin.json": JSON.stringify({ name: "review", version: "0.4.0" }),
        "plugins/review/skills/review/SKILL.md": "Review the change.\n",
        ".codex/config.toml": '[plugins."review@team-tools"]\nenabled = true\n',
      });

      const run = await captured(push);
      expect(run.result).toBe(EXIT_CLEAN);
      expect(sent().plugins?.map((plugin) => [plugin.name, plugin.client, plugin.sourceFile])).toEqual([["plugin:review@codex:team-tools", "codex", ".codex/config.toml"]]);
    },
    TIMEOUT,
  );

  it(
    "sends a plugin that cannot be pinned in unreachablePlugins, not as an unreachable server",
    async () => {
      await withServer();
      await enable({ "formatter@acme-tools": true, "runner@acme-tools": true });

      const run = await captured(push);
      expect(run.result).toBe(EXIT_CLEAN);
      const body = sent();
      expect(body.unreachable).toEqual([]);
      expect(body.plugins?.map((plugin) => plugin.name)).toEqual([KEY]);
      expect(body.unreachablePlugins).toEqual([{ plugin: RUNNER, reason: expect.stringContaining("command") as string }]);
      expect(run.stderr).toContain(`not pinned: ${RUNNER} could not be pinned, so it was not audited.`);
      expect(run.stderr).not.toContain("not read:");
    },
    TIMEOUT,
  );

  it(
    "sends why a plugin could not be read without an address's credentials, query or a token",
    async () => {
      const token = "ghp_0123456789abcdefghijABCDEFGHIJ012345";
      // Not a git URL, so Devin's reader quotes it in the reason, as the settings file writes it.
      await settings(root, { requiredPlugins: [{ source: "url", url: `ftp://deploy:hunter2@example.com/${token}/tools?key=querysecret#frag` }] }, ".devin/config.json");

      const run = await captured(push);
      expect(run.result).toBe(EXIT_CLEAN);
      const body = sent();
      expect(body.unreachable).toEqual([]);
      // A file that names no plugin it can be read as is reported by its path, as `check` reports it, and said to be a file.
      expect(body.unreachablePlugins).toEqual([
        { plugin: ".devin/config.json", reason: 'requiredPlugins[0] has a url source whose url "ftp://example.com/[redacted]/tools" is not a git URL', file: true },
      ]);
      for (const secret of ["hunter2", "querysecret", "frag", token]) expect(received[0]!.body).not.toContain(secret);
    },
    TIMEOUT,
  );

  it(
    "cuts a reason to the 2,000 characters a control plane accepts",
    async () => {
      await settings(root, { requiredPlugins: [{ source: "url", url: `ftp://example.com/${"a ".repeat(1_500)}` }] }, ".devin/config.json");

      expect((await captured(push)).result).toBe(EXIT_CLEAN);
      const [failure] = sent().unreachablePlugins ?? [];
      expect(failure!.reason.length).toBeLessThanOrEqual(2_000);
      expect(failure!.reason).toMatch(/ … \(\d+ more characters\)$/);
    },
    TIMEOUT,
  );

  it(
    "sends a reading of plugins alone, rather than finding nothing to push",
    async () => {
      await enable({ "formatter@acme-tools": true });

      const run = await captured(push);
      expect(run.result).toBe(EXIT_CLEAN);
      expect(run.stderr).not.toContain("nothing to push");
      const body = sent();
      expect(body.servers).toEqual([]);
      expect(body.unreachable).toEqual([]);
      expect(body.plugins?.map((plugin) => plugin.name)).toEqual([KEY]);
      expect(run.stdout).toContain("· 0 server(s) and 1 plugin(s) ·");
    },
    TIMEOUT,
  );

  it(
    "sends both lists empty for a project with no plugin, after a servers' half that is as it was",
    async () => {
      await withServer();
      // A settings file read for plugins, enabling none: the capture looked, and found nothing to send.
      await settings(root, { permissions: { allow: [] } });
      // 0.7.0's answer, with no plugins count: two empty lists dropped is nothing to mention.
      answer = { status: 201, body: verdict() };

      const run = await captured(push);
      expect(run.result).toBe(EXIT_CLEAN);
      const raw = sent() as unknown as Record<string, unknown>;
      expect(raw["plugins"]).toEqual([]);
      expect(raw["unreachablePlugins"]).toEqual([]);
      // The servers' half, in the order and the bytes it was sent before plugins were, then the two lists, then the three of plugins' servers.
      const serversHalf = JSON.stringify({
        project: raw["project"],
        ref: raw["ref"],
        commit: raw["commit"],
        context: raw["context"],
        collectorVersion: raw["collectorVersion"],
        servers: raw["servers"],
        unreachable: raw["unreachable"],
      });
      expect(received[0]!.body).toBe(`${serversHalf.slice(0, -1)},"plugins":[],"unreachablePlugins":[],"pluginServers":[],"unreachablePluginServers":[],"pluginCodeServers":[]}`);
      expect(run.stdout).toContain("· web · 1 server(s) · reading");
      expect(run.stderr).not.toContain("does not record plugins");
    },
    TIMEOUT,
  );

  it(
    "names a plugin's change by its key and file, set apart as check sets them, and a server's as before",
    async () => {
      await enable({ "formatter@acme-tools": true });
      answer = {
        status: 201,
        body: verdict({
          verdict: "drift",
          exitCode: 1,
          changes: [
            { kind: "plugin.context.changed", severity: "high", server: KEY, member: "skills/format/SKILL.md", summary: "skills/format/SKILL.md changed, and it reaches the model" },
            { kind: "tool.description.changed", severity: "medium", server: "wire", member: "read_file", summary: "description changed" },
          ],
          plugins: { recorded: 1 },
        }),
      };

      const run = await captured(push);
      expect(run.result).toBe(EXIT_DRIFT);
      expect(run.stdout).toContain(`● ${KEY} › skills/format/SKILL.md  skills/format/SKILL.md changed, and it reaches the model`);
      expect(run.stdout).toContain("● wire/read_file  description changed");
    },
    TIMEOUT,
  );
});

describe("push to a control plane from before plugins", () => {
  it(
    "keeps its verdict on the servers and says the plugins were not recorded",
    async () => {
      await withServer();
      await enable({ "formatter@acme-tools": true });
      // 0.7.0's answer: the reading was recorded, and nothing in it mentions plugins.
      answer = { status: 201, body: verdict({ verdict: "drift", exitCode: 1, changes: [{ kind: "server.added", severity: "high", server: "wire", summary: "new server" }] }) };

      const run = await captured(push);
      expect(run.result).toBe(EXIT_DRIFT);
      const notes = run.stderr.split("\n").filter((line) => line.includes("does not record plugins"));
      expect(notes).toEqual(["note: this control plane does not record plugins yet, so the plugins in this reading were not recorded. That needs control plane 0.8.0 or later."]);
    },
    TIMEOUT,
  );

  it(
    "says why a reading of plugins alone was refused as empty",
    async () => {
      await enable({ "formatter@acme-tools": true });
      answer = { status: 422, body: { error: { code: "empty_reading", message: "A reading has to contain at least one server or one failure" } } };

      const run = await captured(push);
      expect(run.result).toBe(EXIT_INCOMPLETE);
      expect(run.stderr).toContain(
        "push failed: this control plane does not record plugins yet, and this reading holds nothing but plugins, so it was refused as empty. That needs control plane 0.8.0 or later.",
      );
      expect(run.stderr).not.toContain("at least one server");
    },
    TIMEOUT,
  );

  it(
    "says the same for a reading of plugins that could not be pinned",
    async () => {
      await enable({ "runner@acme-tools": true });
      answer = { status: 422, body: { error: { code: "empty_reading", message: "A reading has to contain at least one server or one failure" } } };

      const run = await captured(push);
      expect(run.result).toBe(EXIT_INCOMPLETE);
      expect(sent().unreachablePlugins?.map((failure) => failure.plugin)).toEqual([RUNNER]);
      expect(run.stderr).toContain("refused as empty. That needs control plane 0.8.0 or later.");
    },
    TIMEOUT,
  );
});

describe("a control plane's limits on plugins", () => {
  it(
    "refuses more than 500 plugins before sending anything",
    async () => {
      const names = Array.from({ length: 501 }, (_, index) => `p${String(index).padStart(3, "0")}`);
      await repository(join(base, "many"), {
        ".claude-plugin/marketplace.json": catalogue(
          "many",
          names.map((name) => ({ name, source: `./plugins/${name}` })),
        ),
        ...Object.fromEntries(names.map((name) => [`plugins/${name}/SKILL.md`, `${name}\n`])),
      });
      await settings(root, {
        extraKnownMarketplaces: { many: { source: { source: "git", url: fileUrl(join(base, "many")) } } },
        enabledPlugins: Object.fromEntries(names.map((name) => [`${name}@many`, true])),
      });

      const run = await captured(push);
      expect(run.result).toBe(EXIT_INCOMPLETE);
      expect(run.stderr).toContain("push refused: this project enables 501 plugins, and a control plane accepts at most 500 in one reading. Nothing was sent.");
      expect(received).toHaveLength(0);
    },
    120_000,
  );

  it(
    "refuses more than 500 plugins that could not be pinned",
    async () => {
      // None of them is in the marketplace, so each is a plugin that could not be pinned.
      await enable(Object.fromEntries(Array.from({ length: 501 }, (_, index) => [`missing${index}@acme-tools`, true])));

      const run = await captured(push);
      expect(run.result).toBe(EXIT_INCOMPLETE);
      expect(run.stderr).toContain("push refused: this project has 501 plugins that could not be pinned, and a control plane accepts at most 500 in one reading.");
      expect(received).toHaveLength(0);
    },
    120_000,
  );

  it(
    "cuts the name of a plugin that could not be pinned to 300 characters, and still sends the reading",
    async () => {
      // Not in the marketplace, so it is a failure, named by a key past the control plane's 300.
      const key = `plugin:f${"o".repeat(300)}@acme-tools`;
      await enable({ [key.slice("plugin:".length)]: true });

      const run = await captured(push);
      expect(run.result).toBe(EXIT_CLEAN);
      const [failure] = sent().unreachablePlugins ?? [];
      expect(failure!.plugin).toBe(`${key.slice(0, 299)}…`);
      expect(failure!.plugin).toHaveLength(300);
      // What is printed here is not cut.
      expect(run.stderr).toContain(`not pinned: ${key} could not be pinned`);
    },
    TIMEOUT,
  );

  it(
    "refuses a plugin key longer than 300 characters",
    async () => {
      const name = `f${"o".repeat(300)}`;
      await repository(join(base, "long"), {
        ".claude-plugin/marketplace.json": catalogue("acme-tools", [{ name, source: "./plugins/long" }]),
        "plugins/long/SKILL.md": "long\n",
      });
      await settings(root, { extraKnownMarketplaces: { "acme-tools": { source: { source: "git", url: fileUrl(join(base, "long")) } } }, enabledPlugins: { [`${name}@acme-tools`]: true } });

      const run = await captured(push);
      expect(run.result).toBe(EXIT_INCOMPLETE);
      expect(run.stderr).toMatch(/push refused: the plugin key plugin:fo+… is 319 characters, and a control plane accepts at most 300\. Nothing was sent\./);
      expect(received).toHaveLength(0);
    },
    TIMEOUT,
  );
});
