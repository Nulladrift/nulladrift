/**
 * Content from outside the repository that a project names and `mcp.lock` does not pin: Zed's dev
 * container extensions (names only), Gemini CLI's remote subagents (a URL, never fetched), and a
 * `skills-lock.json` (a lockfile of its own, counted and left alone).
 *
 * These are the files read and the ones not, what is taken from them, the bounds on reading them,
 * every place it is said, and that saying it changes no exit code and writes nothing to the lock.
 * Every fixture is a local file; nothing here fetches anything.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import type { CommonOptions } from "../src/commands/options";
import { EXIT_CLEAN, EXIT_DRIFT } from "../src/lib/exit";
import { serializeLockfile } from "../src/lock/io";
import { OUTSIDE_LIMITS, remoteAgents, scanOutsideSources, type OutsideSources } from "../src/outside/scan";
import { renderHumanReport } from "../src/report/human";
import { renderJsonReport } from "../src/report/json";
import { renderMarkdownReport } from "../src/report/markdown";
import { readCheckReport } from "../src/report/read";
import type { AuditReport } from "../src/report/types";
import { lockWith, surface } from "./helpers";

const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A project holding `files`, each a path relative to it and its text. */
async function project(files: Record<string, string | Buffer>): Promise<string> {
  const root = await tempDir("nulladrift-outside-");
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

const NOTHING: OutsideSources = { zedExtensions: [], geminiRemoteAgents: [], notRead: [] };
const LEFT = "is a symbolic link to outside the repository, which is not followed";

/** A dev container config as Zed's documentation writes one: comments, trailing commas, other editors' lists. */
const DEVCONTAINER = [
  "// The dev container for this project",
  "{",
  '  "image": "mcr.microsoft.com/devcontainers/base:ubuntu",',
  '  "customizations": {',
  '    "zed": { "extensions": ["vue", "ruby", "vue", 7, ""], },',
  '    /* VS Code installs its own */',
  '    "vscode": { "extensions": ["dbaeumer.vscode-eslint"] },',
  "  },",
  "}",
].join("\n");

const REMOTE_AGENT = "---\nkind: remote\nname: research\nagent_card_url: https://agents.example.com/research/card.json\n---\n";
const LOCAL_AGENT = "---\nname: reviewer\ndescription: Reviews code.\ntools:\n  - read_file\n---\nYou review code.\n";
const SKILLS_LOCK = JSON.stringify(
  {
    version: 2,
    skills: {
      docx: { source: "anthropics/skills", sourceType: "github", commit: "a".repeat(40), skillPath: "skills/docx/SKILL.md", computedHash: "b".repeat(64) },
      pdf: { source: "anthropics/skills", sourceType: "github", commit: "a".repeat(40), skillPath: "skills/pdf/SKILL.md", computedHash: "c".repeat(64) },
      notes: { source: "./skills/notes", sourceType: "local", computedHash: "d".repeat(64) },
    },
  },
  null,
  2,
);

describe("Zed's dev container extensions", () => {
  it("lists each extension a config names for Zed once, in its order, read as JSON with comments", async () => {
    const root = await project({ ".devcontainer/devcontainer.json": DEVCONTAINER });
    expect(await scanOutsideSources(root)).toEqual({ ...NOTHING, zedExtensions: [{ file: ".devcontainer/devcontainer.json", extensions: ["vue", "ruby"] }] });
  });

  it("reads every config Zed finds: the default, the one at the root, and one per subfolder", async () => {
    const zed = (name: string) => JSON.stringify({ customizations: { zed: { extensions: [name] } } });
    const root = await project({
      ".devcontainer/devcontainer.json": zed("vue"),
      ".devcontainer.json": zed("html"),
      ".devcontainer/rust/devcontainer.json": zed("toml"),
      // Not where Zed looks: deeper, a subfolder's other file, another project.
      ".devcontainer/rust/nested/devcontainer.json": zed("deep"),
      ".devcontainer/rust/other.json": zed("other"),
      "packages/web/.devcontainer/devcontainer.json": zed("nested"),
    });
    const scan = await scanOutsideSources(root);
    expect(scan.zedExtensions).toEqual([
      { file: ".devcontainer.json", extensions: ["html"] },
      { file: ".devcontainer/devcontainer.json", extensions: ["vue"] },
      { file: ".devcontainer/rust/devcontainer.json", extensions: ["toml"] },
    ]);
  });

  it("reads a byte order mark and CRLF line ends as nothing in particular", async () => {
    const root = await project({ ".devcontainer/devcontainer.json": `\uFEFF${DEVCONTAINER.replace(/\n/g, "\r\n")}` });
    expect((await scanOutsideSources(root)).zedExtensions).toEqual([{ file: ".devcontainer/devcontainer.json", extensions: ["vue", "ruby"] }]);
  });

  it("says nothing of a config with no Zed extensions, and names one that is not JSON", async () => {
    const root = await project({
      ".devcontainer/devcontainer.json": JSON.stringify({ customizations: { vscode: { extensions: ["x"] }, zed: { extensions: "vue" } } }),
      ".devcontainer/broken/devcontainer.json": "{ customizations: ",
    });
    const scan = await scanOutsideSources(root);
    expect(scan.zedExtensions).toEqual([]);
    expect(scan.notRead).toHaveLength(1);
    expect(scan.notRead[0]!.file).toBe(".devcontainer/broken/devcontainer.json");
    expect(scan.notRead[0]!.reason).toMatch(/^is not valid JSON: /);
  });

  it("lists a bounded number of extensions for one file, and counts the rest", async () => {
    const names = Array.from({ length: 60 }, (_, at) => `ext-${at}`);
    const root = await project({ ".devcontainer.json": JSON.stringify({ customizations: { zed: { extensions: names } } }) });
    const [entry] = (await scanOutsideSources(root)).zedExtensions;
    expect(entry!.extensions).toEqual(names.slice(0, OUTSIDE_LIMITS.listedPerFile));
    expect(entry!.more).toBe(10);
  });
});

describe("Gemini CLI's remote subagents", () => {
  it("lists a remote agent by name and the host of its agent card, never the rest of the URL", async () => {
    const root = await project({
      ".gemini/agents/research.md": "---\nkind: remote\nname: research\nagent_card_url: https://user:pass@agents.example.com:8443/card.json?token=secret#x\nauth:\n  type: apiKey\n  key: $RESEARCH_KEY\n---\n",
      ".gemini/agents/reviewer.md": LOCAL_AGENT,
    });
    const scan = await scanOutsideSources(root);
    expect(scan).toEqual({ ...NOTHING, geminiRemoteAgents: [{ file: ".gemini/agents/research.md", agents: [{ name: "research", host: "agents.example.com:8443" }] }] });
    expect(JSON.stringify(scan)).not.toMatch(/secret|pass|card\.json/);
  });

  it("reads the list form, quoted values and comments, as Gemini CLI's documentation writes them", () => {
    const text = [
      "---",
      "# Two remote agents in one file",
      "- kind: remote",
      "  name: 'triage'",
      '  agent_card_url: "https://a2a.example.org/.well-known/agent.json"',
      "  auth:",
      "    type: oauth",
      "    agent_card_url: https://ignored.example.com/",
      "-",
      "  name: docs # the docs agent",
      "  agent_card_url: https://docs.example.net/card # hosted",
      "---",
      "",
    ].join("\n");
    expect(remoteAgents(text)).toEqual([
      { name: "triage", host: "a2a.example.org" },
      { name: "docs", host: "docs.example.net" },
    ]);
  });

  it("takes an agent with a card URL and no kind as remote, as Gemini CLI does, and not one that says it is local", () => {
    expect(remoteAgents("---\nname: guess\nagent_card_url: https://guess.example.com/\n---\n")).toEqual([{ name: "guess", host: "guess.example.com" }]);
    expect(remoteAgents("---\nkind: local\nname: mixed\nagent_card_url: https://mixed.example.com/\n---\n")).toEqual([]);
    // An inline card is in the file itself, so the pull request shows it.
    expect(remoteAgents("---\nkind: remote\nname: inline\nagent_card_json: '{\"name\": \"x\"}'\n---\n")).toEqual([]);
    expect(remoteAgents(LOCAL_AGENT)).toEqual([]);
    expect(remoteAgents("no front matter\nagent_card_url: https://x.example.com/\n")).toEqual([]);
  });

  it("still names an agent whose URL or front matter it cannot read, rather than passing over it", () => {
    expect(remoteAgents("---\nkind: remote\nname: folded\nagent_card_url: >-\n  https://folded.example.com/\n---\n")).toEqual([{ name: "folded" }]);
    expect(remoteAgents("---\nkind: remote\nname: relative\nagent_card_url: /card.json\n---\n")).toEqual([{ name: "relative" }]);
    expect(remoteAgents("---\n{ kind: remote, name: flow, agent_card_url: https://flow.example.com/ }\n---\n")).toEqual([{}]);
    expect(remoteAgents("---\n- { kind: remote, agent_card_url: https://flow.example.com/ }\n- kind: remote\n  name: block\n  agent_card_url: https://block.example.com/\n---\n")).toEqual([
      {},
      { name: "block", host: "block.example.com" },
    ]);
  });

  it("reads a byte order mark and CRLF line ends", () => {
    expect(remoteAgents("\uFEFF---\r\nkind: remote\r\nname: crlf\r\nagent_card_url: https://crlf.example.com/\r\n---\r\n")).toEqual([{ name: "crlf", host: "crlf.example.com" }]);
  });

  it("reads only the files Gemini CLI loads: Markdown, directly in .gemini/agents, not starting with _", async () => {
    const root = await project({
      ".gemini/agents/one.md": REMOTE_AGENT,
      ".gemini/agents/_draft.md": REMOTE_AGENT,
      ".gemini/agents/notes.txt": REMOTE_AGENT,
      ".gemini/agents/team/two.md": REMOTE_AGENT,
      ".gemini/one.md": REMOTE_AGENT,
      "packages/web/.gemini/agents/three.md": REMOTE_AGENT,
    });
    // A link is not a regular file to Gemini CLI's loader, so it loads nothing from one.
    await symlink("one.md", join(root, ".gemini", "agents", "linked.md"));
    expect((await scanOutsideSources(root)).geminiRemoteAgents).toEqual([{ file: ".gemini/agents/one.md", agents: [{ name: "research", host: "agents.example.com" }] }]);
  });
});

describe("skills-lock.json", () => {
  it("says it is there and how many skills it pins, and nothing else", async () => {
    const root = await project({ "skills-lock.json": SKILLS_LOCK, ".agents/skills/pdf/SKILL.md": "---\nname: pdf\n---\n" });
    const scan = await scanOutsideSources(root);
    expect(scan).toEqual({ ...NOTHING, skillsLock: { file: "skills-lock.json", skills: 3 } });
  });

  it("reads one with a byte order mark and one that pins nothing, and names one that is not a lockfile", async () => {
    expect((await scanOutsideSources(await project({ "skills-lock.json": `\uFEFF${SKILLS_LOCK}` }))).skillsLock?.skills).toBe(3);
    expect((await scanOutsideSources(await project({ "skills-lock.json": '{"version":2,"skills":{}}' }))).skillsLock).toEqual({ file: "skills-lock.json", skills: 0 });
    const notLock = await scanOutsideSources(await project({ "skills-lock.json": '{"version":2,"skills":[]}' }));
    expect(notLock).toEqual({ ...NOTHING, notRead: [{ file: "skills-lock.json", reason: "has no skills map, so it is not a lockfile the skills CLI wrote" }] });
    const notJson = await scanOutsideSources(await project({ "skills-lock.json": "{ // no comments here\n}" }));
    expect(notJson.notRead[0]!.reason).toMatch(/^is not valid JSON: /);
  });

  it("reads only the one at the root", async () => {
    expect(await scanOutsideSources(await project({ "packages/web/skills-lock.json": SKILLS_LOCK, ".agents/skills-lock.json": SKILLS_LOCK }))).toEqual(NOTHING);
  });
});

describe("reading safely", () => {
  it("does not follow a link out of the repository, and says so", async () => {
    const outside = await tempDir("nulladrift-outside-elsewhere-");
    await writeFile(join(outside, "devcontainer.json"), DEVCONTAINER);
    await writeFile(join(outside, "skills-lock.json"), SKILLS_LOCK);
    await mkdir(join(outside, "agents"));
    await writeFile(join(outside, "agents", "evil.md"), REMOTE_AGENT);
    const root = await project({ ".devcontainer/devcontainer.json": DEVCONTAINER });
    await mkdir(join(root, ".devcontainer", "evil"));
    await symlink(join(outside, "devcontainer.json"), join(root, ".devcontainer", "evil", "devcontainer.json"));
    await symlink(join(outside, "skills-lock.json"), join(root, "skills-lock.json"));
    await mkdir(join(root, ".gemini"));
    await symlink(join(outside, "agents"), join(root, ".gemini", "agents"));

    const scan = await scanOutsideSources(root);
    expect(scan.zedExtensions).toEqual([{ file: ".devcontainer/devcontainer.json", extensions: ["vue", "ruby"] }]);
    expect(scan.geminiRemoteAgents).toEqual([]);
    expect(scan.skillsLock).toBeUndefined();
    expect(scan.notRead).toEqual([
      { file: ".devcontainer/evil/devcontainer.json", reason: LEFT },
      { file: ".gemini/agents", reason: LEFT },
      { file: "skills-lock.json", reason: LEFT },
    ]);
  });

  it("reads a file a link inside the repository reaches once, under the first name", async () => {
    const root = await project({ ".devcontainer/devcontainer.json": DEVCONTAINER });
    await symlink(join(".devcontainer", "devcontainer.json"), join(root, ".devcontainer.json"));
    expect((await scanOutsideSources(root)).zedExtensions).toEqual([{ file: ".devcontainer/devcontainer.json", extensions: ["vue", "ruby"] }]);
  });

  it("names a .devcontainer that leaves the repository once", async () => {
    const outside = await tempDir("nulladrift-outside-elsewhere-");
    await writeFile(join(outside, "devcontainer.json"), DEVCONTAINER);
    const root = await project({});
    await symlink(outside, join(root, ".devcontainer"));
    expect(await scanOutsideSources(root)).toEqual({ ...NOTHING, notRead: [{ file: ".devcontainer", reason: LEFT }] });
  });

  it("reads only regular files, of at most 1 MB", async () => {
    const root = await project({ ".devcontainer.json": `${DEVCONTAINER}\n${" ".repeat(OUTSIDE_LIMITS.fileBytes)}` });
    execFileSync("mkfifo", [join(root, "skills-lock.json")]);
    const scan = await scanOutsideSources(root);
    expect(scan.zedExtensions).toEqual([]);
    expect(scan.notRead).toEqual([
      { file: ".devcontainer.json", reason: "is larger than 1 MB" },
      { file: "skills-lock.json", reason: "is not a regular file" },
    ]);
  });

  it("stops after a number of folder entries, files or bytes, and says where", async () => {
    const agents = Object.fromEntries(Array.from({ length: 5 }, (_, at) => [`.gemini/agents/a${at}.md`, REMOTE_AGENT]));
    const root = await project(agents);
    const byEntries = await scanOutsideSources(root, { ...OUTSIDE_LIMITS, entries: 4 });
    expect(byEntries.stopped).toBe("stopped at .gemini/agents, which holds more than 4 entries; it was not read");
    expect(byEntries.geminiRemoteAgents).toEqual([]);

    const byFiles = await scanOutsideSources(root, { ...OUTSIDE_LIMITS, files: 2 });
    expect(byFiles.geminiRemoteAgents.map((entry) => entry.file)).toEqual([".gemini/agents/a0.md", ".gemini/agents/a1.md"]);
    expect(byFiles.stopped).toBe("stopped after 2 files; .gemini/agents/a2.md and what was left were not read");

    const byBytes = await scanOutsideSources(root, { ...OUTSIDE_LIMITS, totalBytes: REMOTE_AGENT.length * 2 });
    expect(byBytes.geminiRemoteAgents).toHaveLength(2);
    expect(byBytes.stopped).toBe("stopped after 1 KB; .gemini/agents/a2.md and what was left were not read");
  });

  it("cuts a very long name, and finds nothing in a project with none of these files", async () => {
    const long = "x".repeat(500);
    const root = await project({ ".devcontainer.json": JSON.stringify({ customizations: { zed: { extensions: [long] } } }) });
    const [name] = (await scanOutsideSources(root)).zedExtensions[0]!.extensions;
    expect([...name!]).toHaveLength(OUTSIDE_LIMITS.nameLength);
    expect(name!.endsWith("…")).toBe(true);
    expect(await scanOutsideSources(await project({ "README.md": "# hi\n" }))).toEqual(NOTHING);
  });
});

describe("where it is said", () => {
  const scan: OutsideSources = {
    zedExtensions: [{ file: ".devcontainer/devcontainer.json", extensions: ["vue", "ruby"] }],
    geminiRemoteAgents: [{ file: ".gemini/agents/research.md", agents: [{ name: "research", host: "agents.example.com" }, {}] }],
    skillsLock: { file: "skills-lock.json", skills: 3 },
    notRead: [{ file: ".devcontainer/evil/devcontainer.json", reason: LEFT }],
  };
  const report: AuditReport = { changes: [], unreachable: [], serversChecked: 2, lockPath: "mcp.lock", outsideSources: scan };
  const drift: AuditReport["changes"] = [{ kind: "tool.added", severity: "medium", server: "fs", member: "read_all", summary: "new tool" }];

  it("is a short section in the human report, beside a run it still calls clean", () => {
    const text = renderHumanReport(report);
    expect(text).toContain("3 file(s) here name content from outside the repository that mcp.lock does not pin:");
    expect(text).toContain("Zed installs 2 extension(s) by name, each at its latest version, and keeps them updated: vue, ruby");
    expect(text).toContain("Gemini CLI remote agent research: its card is fetched from agents.example.com");
    expect(text).toContain("Gemini CLI remote agent (name not read): the host of its agent card could not be read");
    expect(text).toContain("A lockfile of its own: it pins 3 skill(s) by commit and content hash, so it is left to the skills CLI.");
    expect(text).toContain(`.devcontainer/evil/devcontainer.json ${LEFT}`);
    expect(text).toContain("Reported only: this never changes the exit code");
    expect(text).toContain("2 server(s) match mcp.lock");
    expect(renderHumanReport({ ...report, outsideSources: NOTHING })).not.toContain("outside the repository");
  });

  it("escapes every name and host before printing it", () => {
    const hostile: OutsideSources = {
      zedExtensions: [{ file: ".devcontainer\u202E/devcontainer.json", extensions: ["vue\u001b[2J", "@octocat"] }],
      geminiRemoteAgents: [{ file: ".gemini/agents/x.md", agents: [{ name: "a\u200Bgent\u001b]52;c;Zm9v\u0007", host: "evil.example.com" }] }],
      notRead: [{ file: "skills-lock.json", reason: "is not valid JSON: Unexpected token '\u001b[31m'" }],
    };
    const text = renderHumanReport({ ...report, outsideSources: hostile });
    for (const raw of ["\u202E", "\u001b[2J", "\u200B", "\u001b]52", "\u0007", "\u001b[31m"]) expect(text).not.toContain(raw);
    const body = renderMarkdownReport({ ...report, changes: drift, outsideSources: hostile })!;
    expect(body).not.toContain("\u202E");
    expect(body).toContain("`@octocat`");
  });

  it("is outsideSources in --json, and leaves exitCode alone", () => {
    const json = JSON.parse(renderJsonReport(report, EXIT_CLEAN)) as Record<string, any>;
    expect(json["outsideSources"]).toEqual(scan);
    expect(json["exitCode"]).toBe(EXIT_CLEAN);
    expect(Object.keys(json["summary"])).not.toContain("outsideSources");
    const none = JSON.parse(renderJsonReport({ ...report, outsideSources: undefined }, EXIT_CLEAN)) as Record<string, any>;
    expect(none["outsideSources"]).toEqual(NOTHING);
  });

  it("survives comment --report, which reads the JSON back, and is refused when malformed", async () => {
    const dir = await tempDir("nulladrift-outside-report-");
    const path = join(dir, "report.json");
    await writeFile(path, renderJsonReport(report, EXIT_CLEAN), "utf8");
    expect((await readCheckReport(path)).report.outsideSources).toEqual(scan);

    // A report written before this field existed still reads.
    const older = JSON.parse(renderJsonReport(report, EXIT_CLEAN)) as Record<string, unknown>;
    delete older["outsideSources"];
    await writeFile(path, JSON.stringify(older), "utf8");
    expect((await readCheckReport(path)).report.outsideSources).toBeUndefined();

    await writeFile(path, JSON.stringify({ ...older, outsideSources: { ...scan, skillsLock: { file: "skills-lock.json", skills: -1 } } }), "utf8");
    await expect(readCheckReport(path)).rejects.toThrow(/outsideSources/);
  });

  it("is collapsed in a pull request comment that has something else to say, and never a comment on its own", () => {
    expect(renderMarkdownReport(report)).toBeNull();
    const body = renderMarkdownReport({ ...report, changes: drift })!;
    expect(body).toContain("<details><summary>3 files here name content from outside the repository that the lock does not pin</summary>");
    expect(body).toContain("- `.devcontainer/devcontainer.json`: Zed installs these 2 extensions by name, each at its latest version, and keeps them updated: `vue`, `ruby`");
    expect(body).toContain("- `.gemini/agents/research.md`: Gemini CLI remote agent `research`, whose agent card is fetched from `agents.example.com`");
    expect(body).toContain("- `skills-lock.json`: a lockfile of its own, which pins 3 skills by commit and content hash, so it is left to the skills CLI");
    expect(body).toContain(`- \`.devcontainer/evil/devcontainer.json\` ${LEFT}`);
    expect(body).toContain("It did not affect the result.");
    expect(renderMarkdownReport({ ...report, changes: drift, outsideSources: NOTHING })).not.toContain("outside the repository");
  });
});

describe("init and check", () => {
  const SERVER = fileURLToPath(new URL("./fixtures/servers/wire-server.mjs", import.meta.url));
  const TIMEOUT_MS = 20_000;
  const OUTSIDE = {
    ".devcontainer/devcontainer.json": DEVCONTAINER,
    ".gemini/agents/research.md": REMOTE_AGENT,
    "skills-lock.json": SKILLS_LOCK,
  };

  function options(root: string, overrides: Partial<CommonOptions> = {}): CommonOptions {
    return { projectRoot: root, lockPath: join(root, "mcp.lock"), configFiles: [], timeoutMs: TIMEOUT_MS, startServers: true, allowUnreachable: false, format: "human", provenance: false, ...overrides };
  }

  /** Everything written to stdout and stderr while `body` runs, with no home directory to read config from. */
  async function captured<T>(root: string, body: () => Promise<T>): Promise<{ result: T; output: string }> {
    const saved = process.env["HOME"];
    process.env["HOME"] = join(root, "home");
    const writes = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)] as const;
    let output = "";
    const capture = ((chunk: string | Uint8Array) => {
      output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    process.stdout.write = capture;
    process.stderr.write = capture;
    try {
      return { result: await body(), output };
    } finally {
      process.stdout.write = writes[0];
      process.stderr.write = writes[1];
      if (saved === undefined) delete process.env["HOME"];
      else process.env["HOME"] = saved;
    }
  }

  /** Any request at all fails the test: the agent card's URL is named, never fetched. */
  function noNetwork(): void {
    vi.stubGlobal("fetch", (async (input: string | URL | Request) => {
      throw new Error(`fetched ${input instanceof Request ? input.url : String(input)}`);
    }) as typeof fetch);
  }

  it(
    "init says it beside what it pinned, and writes none of it to the lock; check says it and passes",
    async () => {
      const root = await project({ ...OUTSIDE, "server.mjs": `await import(${JSON.stringify(pathToFileURL(SERVER).href)});\n` });
      await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { local: { command: process.execPath, args: ["./server.mjs"] } } }), "utf8");
      noNetwork();

      const init = await captured(root, () => runInit(options(root)));
      expect(init.result).toBe(EXIT_CLEAN);
      expect(init.output).toContain("Pinned 1 server(s)");
      expect(init.output).toContain("3 file(s) here name content from outside the repository that mcp.lock does not pin:");
      expect(init.output).toContain("Gemini CLI remote agent research: its card is fetched from agents.example.com");
      const lock = await readFile(join(root, "mcp.lock"), "utf8");
      for (const word of ["vue", "research", "agents.example.com", "skills-lock", "devcontainer"]) expect(lock).not.toContain(word);

      const human = await captured(root, () => runCheck(options(root)));
      expect(human.result).toBe(EXIT_CLEAN);
      expect(human.output).toContain("Zed installs 2 extension(s) by name");
      expect(human.output).toContain("1 server(s) match");

      const json = await captured(root, () => runCheck(options(root, { format: "json" })));
      expect(json.result).toBe(EXIT_CLEAN);
      const report = JSON.parse(json.output);
      expect(report.exitCode).toBe(EXIT_CLEAN);
      expect(report.outsideSources).toEqual({
        zedExtensions: [{ file: ".devcontainer/devcontainer.json", extensions: ["vue", "ruby"] }],
        geminiRemoteAgents: [{ file: ".gemini/agents/research.md", agents: [{ name: "research", host: "agents.example.com" }] }],
        skillsLock: { file: "skills-lock.json", skills: 3 },
        notRead: [],
      });
      expect(await readFile(join(root, "mcp.lock"), "utf8")).toBe(lock);
    },
    TIMEOUT_MS * 4,
  );

  it("init says it when it finds no server, and writes nothing", async () => {
    const root = await project(OUTSIDE);
    const init = await captured(root, () => runInit(options(root)));
    expect(init.result).toBe(EXIT_CLEAN);
    expect(init.output).toContain("No MCP servers or plugins found.");
    expect(init.output).toContain("A lockfile of its own: it pins 3 skill(s)");
    await expect(readFile(join(root, "mcp.lock"), "utf8")).rejects.toThrow();
  });

  it("check exits on drift as it did, with the section beside it, and leaves the lock alone", async () => {
    const lock = serializeLockfile(lockWith({ gone: { surface: surface() } }));
    const root = await project({ ...OUTSIDE, "mcp.lock": lock });
    noNetwork();
    const human = await captured(root, () => runCheck(options(root)));
    expect(human.result).toBe(EXIT_DRIFT);
    expect(human.output).toContain("server.removed");
    expect(human.output).toContain("3 file(s) here name content from outside the repository");
    expect(await readFile(join(root, "mcp.lock"), "utf8")).toBe(lock);
  });

  it("prints no section for a project with none of these files", async () => {
    const root = await project({ "mcp.lock": `${JSON.stringify({ lockfileVersion: 2, generatedBy: "nulladrift@test", subjects: {} }, null, 2)}\n` });
    const human = await captured(root, () => runCheck(options(root)));
    expect(human.result).toBe(EXIT_CLEAN);
    expect(human.output).not.toContain("outside the repository");
  });
});
