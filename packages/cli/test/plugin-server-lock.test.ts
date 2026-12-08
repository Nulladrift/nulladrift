/**
 * The lock with a plugin's server in it (DESIGN-PLUGIN-SERVERS.md, decision 3): written as version 4
 * only then, valid against the published JSON Schema, and a lock without one written byte for byte
 * as 0.23.0 wrote it. Also what `policy export` makes of one (decision 6).
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { policyInputFromLock, reseal } from "@nulladrift/core";
import { beforeAll, describe, expect, it } from "vitest";
import { buildLockedServer } from "../src/lock/build";
import { minimumReader, newReaderNotice, parseLockfile, serializeLockfile } from "../src/lock/io";
import { isPluginServerKey, lockfileVersionFor, pluginOfServerKey, pluginServerKey, type LockedPlugin, type Lockfile } from "../src/lock/types";
import { isPluginName, isPluginServerName } from "../src/report/subjects";
import { configured, http, lockWith, makeTool, surface } from "./helpers";

const SCHEMA_URL = new URL("../../../schema/mcp.lock.schema.json", import.meta.url);
let validate: (data: unknown) => boolean;
let errorsOf: () => string;

beforeAll(async () => {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const compiled = ajv.compile(JSON.parse(await readFile(fileURLToPath(SCHEMA_URL), "utf8")) as object);
  validate = (data) => compiled(data) as boolean;
  errorsOf = () => JSON.stringify(compiled.errors, null, 2);
});

const PLUGIN = "plugin:formatter@acme-tools";
const SERVER = pluginServerKey(PLUGIN, "linear");

const plugin: LockedPlugin = reseal({
  kind: "plugin",
  source: { client: "claude-code", file: ".claude/settings.json", scope: "project", alsoIn: [".github/copilot/settings.json"] },
  marketplace: { source: { source: "github", repo: "acme/tools", ref: "main" }, commit: "9".repeat(40) },
  origin: { type: "github", repo: "acme/formatter", requested: "v2.0.0", commit: "a".repeat(40) },
  version: "2.0.0",
  files: { "marketplace-entry.json": `sha256:${"1".repeat(64)}`, ".mcp.json": `sha256:${"2".repeat(64)}` },
  digest: "",
});

/** The locks the fixtures were written from, by 0.23.0 (see fixtures/locks). */
function before(): { v2: Lockfile; v3: Lockfile } {
  const servers = lockWith(
    {
      docs: { config: configured("docs", http("https://docs.example.com/mcp")), surface: surface({ tools: [makeTool({ name: "search", description: "Search the docs." })] }) },
      fs: { surface: surface({ tools: [makeTool({ name: "read_file", description: "Read a file." })] }) },
    },
    { allowUnreachable: false, credentials: { docs: { admin: { API_TOKEN: "ADMIN_TOKEN" } } } },
  );
  const v2: Lockfile = { ...servers, unaudited: { gone: { transport: { type: "http", url: "https://x.example/mcp" } } } };
  const v3: Lockfile = {
    ...v2,
    subjects: { ...v2.subjects, [PLUGIN]: plugin },
    unaudited: { ...v2.unaudited, "plugin:runner@acme-tools": { plugin: { marketplace: { source: "github", repo: "acme/tools" } } } },
  };
  return { v2, v3 };
}

function withPluginServer(): Lockfile {
  const { v3 } = before();
  const server = buildLockedServer(
    { name: SERVER, source: { client: "codex", file: `${PLUGIN} › .mcp.json`, scope: "project", plugin: PLUGIN }, transport: http("https://mcp.linear.app/mcp") },
    surface({ tools: [makeTool({ name: "search_issues", description: "Find issues." })] }),
  );
  return { ...v3, policy: { ...v3.policy, pluginUserConfig: { [PLUGIN]: { api_key: "LINEAR_API_KEY" } } }, subjects: { ...v3.subjects, [SERVER]: server } };
}

const fixture = (name: string) => readFile(fileURLToPath(new URL(`./fixtures/locks/${name}`, import.meta.url)), "utf8");

describe("a lock without a plugin's server", () => {
  it("is written byte for byte as 0.23.0 wrote it, as version 2 or 3", async () => {
    const { v2, v3 } = before();
    expect(serializeLockfile(v2)).toBe(await fixture("v2-from-0.23.0.lock"));
    expect(serializeLockfile(v3)).toBe(await fixture("v3-from-0.23.0.lock"));
    expect(JSON.parse(serializeLockfile(v3)).lockfileVersion).toBe(3);
    // And read back to the same bytes.
    expect(serializeLockfile(parseLockfile(await fixture("v3-from-0.23.0.lock"), "mcp.lock"))).toBe(await fixture("v3-from-0.23.0.lock"));
    expect(minimumReader(v3.subjects, v3.unaudited)).toBe("0.21.0");
  });
});

describe("a lock with a plugin's server", () => {
  it("is version 4, whatever the caller says, and says it needs 0.24.0", () => {
    const lock = withPluginServer();
    const text = serializeLockfile({ ...lock, lockfileVersion: 3 });
    expect(JSON.parse(text).lockfileVersion).toBe(4);
    expect(lockfileVersionFor(lock.subjects)).toBe(4);
    expect(minimumReader(lock.subjects)).toBe("0.24.0");
    expect(newReaderNotice("0.21.0", lock.subjects)).toBe(
      "This lock pins MCP servers that plugins bring, so it is lockfileVersion 4 and needs nulladrift 0.24.0 or later: earlier releases refuse it and say to upgrade. Raise the version your CI runs as well.",
    );
    expect(newReaderNotice("0.24.0", lock.subjects)).toBeUndefined();
  });

  it("is version 4 when the lock only agrees to leave one unaudited, which an older reader would put in an allowlist", () => {
    const { v3 } = before();
    const unaudited = { ...v3.unaudited, [SERVER]: { transport: { type: "http" as const, url: "https://mcp.linear.app/mcp" } } };
    expect(JSON.parse(serializeLockfile({ ...v3, unaudited })).lockfileVersion).toBe(4);
    expect(minimumReader(v3.subjects, unaudited)).toBe("0.24.0");
  });

  it("is refused by the version check of a reader of 2 and 3 (0.23.0), with the message saying to upgrade", () => {
    expect(() => parseLockfile(serializeLockfile(withPluginServer()), "mcp.lock", [2, 3])).toThrow(
      "mcp.lock is lockfileVersion 4; this build understands 2 and 3. Upgrade nulladrift rather than letting it guess.",
    );
  });

  it("is read back with source.plugin and the policy's settings, and validates against the published JSON Schema", () => {
    const lock = withPluginServer();
    const text = serializeLockfile(lock);
    const read = parseLockfile(text, "mcp.lock");
    expect(read.subjects[SERVER]?.source).toEqual({ client: "codex", file: `${PLUGIN} › .mcp.json`, scope: "project", plugin: PLUGIN });
    expect(read.policy?.pluginUserConfig).toEqual({ [PLUGIN]: { api_key: "LINEAR_API_KEY" } });
    expect(serializeLockfile(read)).toBe(text);
    // `plugin` is written last in `source`.
    expect(text).toContain(`"scope": "project",\n        "plugin": "${PLUGIN}"`);
    expect(validate(JSON.parse(text)), errorsOf()).toBe(true);
  });

  it("refuses a setting mapped to a value rather than a variable's name, or a plugin named by anything but its key", () => {
    const text = serializeLockfile(withPluginServer());
    const pasted = text.replace('"LINEAR_API_KEY"', '"lin_api_0123456789abcdef0123456789abcdef"');
    expect(() => parseLockfile(pasted, "mcp.lock")).toThrow(/policy\.pluginUserConfig.*looks like a credential's value|policy\.pluginUserConfig.*environment variable/);
    expect(() => parseLockfile(text.replace(`"pluginUserConfig": {\n      "${PLUGIN}"`, '"pluginUserConfig": {\n      "formatter"'), "mcp.lock")).toThrow(/pluginUserConfig/);
  });
});

describe("a plugin's server's key", () => {
  it("is its plugin's key and its name, with the client's name only when the clients read it differently", () => {
    expect(SERVER).toBe("plugin:formatter@acme-tools › linear");
    expect(pluginServerKey(PLUGIN, "linear", "copilot")).toBe("plugin:formatter@acme-tools › linear (copilot)");
    expect(pluginOfServerKey("plugin:formatter@acme-tools › linear (copilot)")).toBe(PLUGIN);
    expect(isPluginServerKey(PLUGIN)).toBe(false);
    expect(isPluginServerKey("linear")).toBe(false);
    // Reported as a server, under its plugin, never as a plugin.
    expect(isPluginName(SERVER)).toBe(false);
    expect(isPluginServerName(SERVER)).toBe(true);
    expect(isPluginName(PLUGIN)).toBe(true);
  });
});

describe("policy export", () => {
  it("allows a plugin's servers with their plugin, pinned or agreed to be left unaudited", () => {
    const lock = withPluginServer();
    lock.unaudited = { ...lock.unaudited, [pluginServerKey(PLUGIN, "other")]: { transport: { type: "http", url: "https://other.example/mcp" } } };
    const input = policyInputFromLock(lock);
    expect(input.allow.map((entry) => entry.name)).toEqual(["docs", "fs", "gone", pluginServerKey(PLUGIN, "linear"), pluginServerKey(PLUGIN, "other")]);
    expect(input.allow.find((entry) => entry.name === SERVER)).toEqual({ name: SERVER, url: "https://mcp.linear.app/mcp", plugin: PLUGIN });
    expect(input.plugins.map((entry) => entry.key)).toEqual([PLUGIN, "plugin:runner@acme-tools"]);
  });

  it("leaves a plugin's servers out once the lock no longer pins the plugin, and says why", () => {
    const lock = withPluginServer();
    delete lock.subjects[PLUGIN];
    const input = policyInputFromLock(lock);
    expect(input.allow.map((entry) => entry.name)).toEqual(["docs", "fs", "gone"]);
    expect(input.skipped).toContainEqual({ subject: SERVER, kind: "plugin-server", reason: expect.stringMatching(/its plugin plugin:formatter@acme-tools is not approved/) });
  });
});
