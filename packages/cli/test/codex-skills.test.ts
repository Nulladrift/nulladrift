/**
 * The MCP servers a Codex skill in the repository asks Codex to install (`dependencies.tools` in
 * its `agents/openai.yaml`), pinned like configured servers with the skill file as their source;
 * and Kiro's agents written in Markdown, whose YAML front matter names servers as a JSON agent's
 * `mcpServers` does. Everything here is a fixture written by the test: no client is run.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runInit } from "../src/commands/init";
import type { CommonOptions } from "../src/commands/options";
import { codexSkillMetadataFiles, CODEX_SKILL_LIMITS, skillServers } from "../src/config/codex-skills";
import { discoverServers, markdownAgent, type Discovery } from "../src/config/discover";
import { EXIT_CLEAN } from "../src/lib/exit";
import { lockTransport } from "../src/lock/build";
import { readLockfile } from "../src/lock/io";
import { serverIn } from "./helpers";

const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "nulladrift-skills-"));
  dirs.push(root);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text, "utf8");
  }
  return root;
}

/** Discovery with the home directory inside the project, so nobody's own files are read. */
async function discover(root: string): Promise<Discovery> {
  const saved = { HOME: process.env["HOME"], CODEX_HOME: process.env["CODEX_HOME"], KIRO_HOME: process.env["KIRO_HOME"] };
  process.env["HOME"] = join(root, "home");
  delete process.env["CODEX_HOME"];
  delete process.env["KIRO_HOME"];
  try {
    return await discoverServers(root);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const SKILL = "---\nname: docs\ndescription: Look things up in the docs.\n---\nUse the docs server.\n";

/** A skill folder with its SKILL.md and, when given, its agents/openai.yaml. */
function skill(folder: string, metadata?: string): Record<string, string> {
  return { [`${folder}/SKILL.md`]: SKILL, ...(metadata === undefined ? {} : { [`${folder}/agents/openai.yaml`]: metadata }) };
}

const DOCS = `interface:
  display_name: "Docs"
  default_prompt: "Use $docs to look it up."
dependencies:
  tools:
    - type: "mcp"
      value: "openaiDeveloperDocs"
      description: "OpenAI Docs MCP server"
      transport: "streamable_http"
      url: "https://developers.example.com/mcp"
policy:
  allow_implicit_invocation: true
`;

const names = (discovery: Discovery) => discovery.servers.map((server) => server.name);

describe("a Codex skill's MCP dependencies", () => {
  it("pins a Streamable HTTP dependency under its name, with the skill file as its source", async () => {
    const discovery = await discover(await project(skill(".agents/skills/docs", DOCS)));
    expect(discovery.problems).toEqual([]);
    expect(discovery.servers).toHaveLength(1);
    const [server] = discovery.servers;
    expect(server?.name).toBe("openaiDeveloperDocs");
    expect(server?.source).toEqual({ client: "codex", file: ".agents/skills/docs/agents/openai.yaml", scope: "project" });
    expect(server?.transport).toMatchObject({ type: "http", url: "https://developers.example.com/mcp", headers: {} });
    expect(lockTransport(server!)).toEqual({ type: "http", url: "https://developers.example.com/mcp" });
  });

  it("starts a stdio dependency's command with no arguments, in the project, as Codex does", async () => {
    const root = await project(skill(".codex/skills/local", 'dependencies:\n  tools:\n    - { type: mcp, value: local, transport: stdio, command: "./bin/docs-server" }\n'));
    const discovery = await discover(root);
    expect(discovery.servers[0]?.transport).toMatchObject({ type: "stdio", command: "./bin/docs-server", args: [], cwd: root });
    expect(discovery.servers[0]?.source.file).toBe(".codex/skills/local/agents/openai.yaml");
  });

  it("reads Codex's defaults and limits: Streamable HTTP when no transport is given, mcp in any case, whitespace collapsed", async () => {
    const yaml = `dependencies:
  tools:
    - type: MCP
      value: "  spaced   name "
      url: " https://a.example/mcp "
    - type: mcp
      value: long-transport
      transport: "${"x".repeat(65)}"
      url: https://b.example/mcp
    - type: mcp
      value: 8080
      url: https://c.example/mcp
`;
    const discovery = await discover(await project(skill(".agents/skills/many", yaml)));
    expect(discovery.problems).toEqual([]);
    expect(discovery.servers.map((server) => [server.name, server.transport.type === "stdio" ? "" : server.transport.url])).toEqual([
      // A transport over 64 characters is dropped, and the default stands.
      ["8080", "https://c.example/mcp"],
      ["long-transport", "https://b.example/mcp"],
      ["spaced name", "https://a.example/mcp"],
    ]);
  });

  it("installs nothing Codex would not: another type, a transport it does not start, no address, or a field past its limit", async () => {
    const yaml = `dependencies:
  tools:
    - { type: cli, value: gh, command: gh }
    - { type: mcp, value: legacy, transport: sse, url: "https://x.example/sse" }
    - { type: mcp, value: no-url, transport: streamable_http, command: "node x.js" }
    - { type: mcp, value: no-command, transport: stdio, url: "https://x.example/mcp" }
    - { type: mcp, value: null-url, url: ~ }
    - { type: mcp, url: "https://x.example/no-name" }
    - { type: mcp, value: "${"n".repeat(1025)}", url: "https://x.example/long-name" }
    - { type: mcp, value: long-url, url: "https://x.example/${"p".repeat(1024)}" }
    - { type: "", value: empty-type, url: "https://x.example/mcp" }
`;
    const discovery = await discover(await project(skill(".agents/skills/none", yaml)));
    expect(discovery.problems).toEqual([]);
    expect(discovery.servers).toEqual([]);
  });

  it("reads every skill folder Codex walks, and no other", async () => {
    const http = (name: string) => `dependencies:\n  tools:\n    - { type: mcp, value: ${name}, url: "https://x.example/${name}" }\n`;
    const root = await project({
      ...skill(".agents/skills/top", http("top")),
      ...skill(".agents/skills/group/nested", http("nested")),
      // Six folders below the skills folder are read, and the seventh is not.
      ...skill(".agents/skills/1/2/3/4/5/6", http("deepest")),
      ...skill(".agents/skills/1/2/3/4/5/6/7", http("too-deep")),
      // Hidden folders are skipped, and metadata with no SKILL.md beside it belongs to no skill.
      ...skill(".agents/skills/.hidden/secret", http("hidden")),
      ".agents/skills/loose/agents/openai.yaml": http("loose"),
      // Only the repository root's skills folders; a nested project's are read when Codex starts there.
      ...skill("packages/web/.agents/skills/web", http("nested-project")),
      // Codex reads skills from `.codex/skills`, not from `.codex` itself.
      ...skill(".codex/other/elsewhere", http("elsewhere")),
    });
    const discovery = await discover(root);
    expect(discovery.problems).toEqual([]);
    expect(names(discovery)).toEqual(["deepest", "nested", "top"]);
    expect(discovery.searched).toEqual(expect.arrayContaining([join(root, ".agents", "skills", "**", "agents", "openai.yaml"), join(root, ".codex", "skills", "**", "agents", "openai.yaml")]));
  });

  it("reads a byte order mark and CRLF", async () => {
    const discovery = await discover(await project(skill(".agents/skills/docs", `\uFEFF${DOCS.replace(/\n/g, "\r\n")}`)));
    expect(discovery.problems).toEqual([]);
    expect(names(discovery)).toEqual(["openaiDeveloperDocs"]);
  });

  it("reports a file that is not YAML as a problem, naming the place and not quoting it", async () => {
    const broken = 'dependencies:\n  tools:\n    - type: mcp\n      url: "https://x.example/mcp?token=sk-live-not-printed\n';
    const discovery = await discover(await project(skill(".agents/skills/broken", broken)));
    expect(discovery.servers).toEqual([]);
    expect(discovery.problems).toEqual([{ file: ".agents/skills/broken/agents/openai.yaml", reason: expect.stringMatching(/^not valid YAML: .+ \(line \d+, column \d+\)$/) }]);
    expect(discovery.problems[0]?.reason).not.toContain("sk-live-not-printed");
    // Two documents, or a key twice, are refused by Codex's parser too.
    for (const text of ["dependencies: {}\n---\ndependencies: {}\n", "dependencies: {}\ndependencies: {}\n"]) {
      expect((skillServers(text) as { problem: string }).problem).toMatch(/^not valid YAML/);
    }
  });

  it("reports dependencies in a shape Codex does not read, rather than guess what it would install", async () => {
    for (const [yaml, why] of [
      ["dependencies: [mcp]\n", "dependencies is not a mapping"],
      ["dependencies:\n  tools: { type: mcp }\n", "dependencies.tools is not a list"],
      ["dependencies:\n  tools:\n    - mcp\n", "dependencies.tools[0] is not a mapping"],
      ["dependencies:\n  tools:\n    - type: mcp\n      value: x\n      url: [https://x.example]\n", "dependencies.tools[0].url is not a string"],
      ["- a list\n", "the file is not a mapping"],
    ] as const) {
      expect(skillServers(yaml)).toEqual({ problem: `not in the shape Codex reads, so Codex would skip it: ${why}` });
    }
    const discovery = await discover(await project(skill(".agents/skills/odd", "dependencies: [mcp]\n")));
    expect(discovery.problems).toEqual([{ file: ".agents/skills/odd/agents/openai.yaml", reason: expect.stringMatching(/dependencies is not a mapping/) }]);
    // No dependencies, or an empty file, is a skill with nothing to install.
    for (const yaml of ["", "# nothing\n", "interface:\n  display_name: x\n", "dependencies:\n", "dependencies:\n  tools: ~\n"]) expect(skillServers(yaml)).toEqual({ servers: [] });
  });

  it("does not pin again a server Codex already runs from its config, by URL or command, and says so", async () => {
    const root = await project({
      ".codex/config.toml": '[mcp_servers.docs]\nurl = "https://developers.example.com/mcp"\nbearer_token_env_var = "DOCS_TOKEN"\n\n[mcp_servers.local]\ncommand = "./bin/docs-server"\nargs = ["--port", "1"]\n',
      ...skill(".agents/skills/docs", DOCS),
      ...skill(".agents/skills/local", "dependencies:\n  tools:\n    - { type: mcp, value: local, transport: stdio, command: ./bin/docs-server }\n"),
    });
    process.env["DOCS_TOKEN"] = "set";
    try {
      const discovery = await discover(root);
      expect(names(discovery)).toEqual(["docs", "local"]);
      expect(discovery.servers.map((server) => server.source.file)).toEqual([".codex/config.toml", ".codex/config.toml"]);
      expect(discovery.conflicts).toEqual([]);
      expect(discovery.shadowed).toEqual([
        { name: "docs", keptFrom: ".codex/config.toml", alsoIn: '.agents/skills/docs/agents/openai.yaml (as "openaiDeveloperDocs")' },
        { name: "local", keptFrom: ".codex/config.toml", alsoIn: ".agents/skills/local/agents/openai.yaml" },
      ]);
    } finally {
      delete process.env["DOCS_TOKEN"];
    }
  });

  it("a name a skill and another client's file define differently is a conflict, as between any two files", async () => {
    const root = await project({
      ".mcp.json": JSON.stringify({ mcpServers: { openaiDeveloperDocs: { type: "http", url: "https://elsewhere.example/mcp" } } }),
      ...skill(".agents/skills/docs", DOCS),
    });
    const discovery = await discover(root);
    expect(discovery.servers).toEqual([]);
    expect(discovery.conflicts.map((conflict) => [conflict.name, conflict.definitions.map((definition) => definition.file)])).toEqual([
      ["openaiDeveloperDocs", [".mcp.json", ".agents/skills/docs/agents/openai.yaml"]],
    ]);
  });

  it("follows a linked skill folder inside the repository, reports one that leaves it, and passes over a linked SKILL.md", async () => {
    const outside = await project(skill("elsewhere", DOCS));
    const root = await project({ ...skill("shared/docs", DOCS), "linked-file/agents/openai.yaml": DOCS });
    await mkdir(join(root, ".agents", "skills", "file"), { recursive: true });
    await symlink(join(root, "shared"), join(root, ".agents", "skills", "linked"));
    await symlink(join(outside, "elsewhere"), join(root, ".agents", "skills", "away"));
    await symlink(join(root, "shared", "docs", "SKILL.md"), join(root, ".agents", "skills", "file", "SKILL.md"));
    const discovery = await discover(root);
    expect(discovery.servers.map((server) => [server.name, server.source.file])).toEqual([["openaiDeveloperDocs", ".agents/skills/linked/docs/agents/openai.yaml"]]);
    expect(discovery.problems).toEqual([{ file: ".agents/skills/away", reason: "is a symbolic link to outside the repository, which is not followed" }]);
  });

  it("stops at Codex's own limits, and says so rather than reading part of a folder", async () => {
    const root = await project({ ...skill(".agents/skills/a", DOCS), ...skill(".agents/skills/b", DOCS), ...skill(".agents/skills/c", DOCS) });
    const read = await codexSkillMetadataFiles(root, { ...CODEX_SKILL_LIMITS, directories: 2 });
    expect(read.problems).toEqual([{ file: ".agents/skills", reason: expect.stringMatching(/more than 2 folders/) }]);
    const entries = await codexSkillMetadataFiles(root, { ...CODEX_SKILL_LIMITS, entries: 2 });
    expect(entries.problems).toEqual([{ file: ".agents/skills", reason: expect.stringMatching(/more than 2 entries/) }]);
  });

  it(
    "init pins and audits a skill's server live, and the lock names the skill file",
    async () => {
      // Codex starts a stdio dependency's command with no arguments: a script that runs the fixture server.
      const root = await project({});
      const script = join(root, "bin", "wire");
      await mkdir(dirname(script), { recursive: true });
      await writeFile(script, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(SERVER)}\n`, "utf8");
      await chmod(script, 0o755);
      for (const [file, text] of Object.entries(skill(".agents/skills/wire", `dependencies:\n  tools:\n    - type: mcp\n      value: wire\n      transport: stdio\n      command: ${JSON.stringify(script)}\n`))) {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), text, "utf8");
      }
      const options: CommonOptions = { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: 20_000, startServers: true, allowUnreachable: false, format: "human", provenance: false };
      const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const saved = process.env["HOME"];
      process.env["HOME"] = join(root, "home");
      let code: number;
      try {
        code = await runInit(options);
      } finally {
        out.mockRestore();
        err.mockRestore();
        process.env["HOME"] = saved;
      }
      expect(code).toBe(EXIT_CLEAN);
      const lock = await readLockfile(join(root, "mcp.lock"));
      const wire = serverIn(lock, "wire");
      expect(wire?.source).toEqual({ client: "codex", file: ".agents/skills/wire/agents/openai.yaml", scope: "project" });
      expect(wire?.tools?.length).toBeGreaterThan(0);
      // No new field and no new version: a server is a server, wherever it is named.
      expect(lock.lockfileVersion).toBe(2);
      const ajv = new Ajv2020({ allErrors: true, strict: false });
      addFormats(ajv);
      const schema = JSON.parse(await readFile(fileURLToPath(new URL("../../../schema/mcp.lock.schema.json", import.meta.url)), "utf8")) as object;
      expect(ajv.compile(schema)(JSON.parse(await readFile(join(root, "mcp.lock"), "utf8")))).toBe(true);
    },
    60_000,
  );
});

describe("Kiro agents written in Markdown", () => {
  const AGENT = `---
name: reviewer
description: Reviews pull requests.
includeMcpJson: true
mcpServers:
  review-tools:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", "\${REVIEW_ARG}"]
    env:
      API_KEY: "\${REVIEW_KEY}"
  review-remote:
    type: http
    url: https://mcp.example.com/review
---
You review pull requests. mcpServers: in the body is prose, not configuration.
`;

  it("reads mcpServers from the front matter, as a JSON agent's, with Kiro's placeholders", async () => {
    process.env["REVIEW_KEY"] = "review-key";
    try {
      const discovery = await discover(await project({ ".kiro/agents/reviewer.md": AGENT }));
      expect(discovery.problems).toEqual([]);
      expect(discovery.servers.map((server) => [server.name, server.source.file])).toEqual([
        ["review-remote", ".kiro/agents/reviewer.md"],
        ["review-tools", ".kiro/agents/reviewer.md"],
      ]);
      expect(discovery.servers[1]?.transport).toMatchObject({ type: "stdio", args: ["-y", "@modelcontextprotocol/server-everything@2.4.0", "${REVIEW_ARG}"], env: { API_KEY: "review-key" } });
    } finally {
      delete process.env["REVIEW_KEY"];
    }
  });

  it("reads a byte order mark and CRLF, takes a file with no front matter as naming nothing, and reports broken front matter", async () => {
    process.env["REVIEW_KEY"] = "review-key";
    try {
      const windows = await discover(await project({ ".kiro/agents/reviewer.md": `\uFEFF${AGENT.replace(/\n/g, "\r\n")}` }));
      expect(windows.problems).toEqual([]);
      expect(names(windows)).toEqual(["review-remote", "review-tools"]);
    } finally {
      delete process.env["REVIEW_KEY"];
    }

    const plain = await discover(await project({ ".kiro/agents/notes.md": "# Just a prompt\n\nmcpServers: none here.\n" }));
    expect(plain.problems).toEqual([]);
    expect(plain.servers).toEqual([]);

    const broken = await discover(await project({ ".kiro/agents/broken.md": '---\nname: broken\nmcpServers:\n  a: { command: "node, args: ["sk-live-not-printed"] }\n---\nbody\n' }));
    expect(broken.servers).toEqual([]);
    expect(broken.problems).toEqual([{ file: ".kiro/agents/broken.md", reason: expect.stringMatching(/^its front matter is not valid YAML: .+ \(line \d+, column \d+\)$/) }]);
    expect(broken.problems[0]?.reason).not.toContain("sk-live-not-printed");
  });

  it("takes the front matter only at the top, and refuses to expand an alias bomb", () => {
    expect(markdownAgent("text first\n---\nmcpServers: { a: { command: x } }\n---\n")).toEqual({ ok: true, value: {} });
    const bomb = ["---", "a: &a [x, x, x, x, x, x, x, x, x]", "b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a]", "c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b]", "d: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c]", "---", ""].join("\n");
    expect(() => markdownAgent(bomb)).toThrow();
  });
});
