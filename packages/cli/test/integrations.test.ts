/**
 * The CI integrations in `integrations/`, held to what they promise. CircleCI and GitLab fill a
 * parameter in as text before the shell reads the script, so a parameter written into the script
 * was shell: a `version` or `args` from a less trusted source (a pipeline parameter an API trigger
 * set, arguments built from a branch name) ran before the version check. Both now reach the script
 * as variables, and the script itself is run here with bash against hostile values. npm is a stub
 * that records its call and lays out a stand-in CLI, so nothing is fetched.
 */
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const VERSION = (JSON.parse(await readFile(join(ROOT, "packages", "cli", "package.json"), "utf8")) as { version: string }).version;

const ORB_TEXT = await readFile(join(ROOT, "integrations", "circleci", "orb.yml"), "utf8");
const ORB = parse(ORB_TEXT) as {
  executors: { node: { parameters: { tag: { default: string } }; docker: Array<{ image: string }> } };
  commands: { check: { steps: Array<{ run?: { command: string; environment?: Record<string, string> } }> } };
};
const ORB_RUN = ORB.commands.check.steps.find((step) => step.run !== undefined)!.run!;

const GITLAB_TEXT = await readFile(join(ROOT, "integrations", "gitlab", "templates", "check.yml"), "utf8");
const [GITLAB_SPEC, GITLAB_JOBS] = parseAllDocuments(GITLAB_TEXT).map((document) => document.toJS()) as [
  { spec: { inputs: Record<string, { default?: unknown; regex?: string }> } },
  { "nulladrift-check": { image: string; variables: Record<string, { value: string; expand: boolean }>; script: string[] } },
];
const GITLAB_JOB = GITLAB_JOBS["nulladrift-check"];

const DOCKERFILE = await readFile(join(ROOT, "integrations", "bitbucket", "Dockerfile"), "utf8");

/** npm, as far as a script can tell: records its call and lays out a stand-in nulladrift under --prefix. */
const NPM = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.NPM_LOG, JSON.stringify(args) + "\\n");
const root = path.join(args[args.indexOf("--prefix") + 1], "node_modules");
fs.mkdirSync(path.join(root, ".bin"), { recursive: true });
fs.writeFileSync(path.join(root, ".bin", "nulladrift"), "#!/usr/bin/env node\\nif (process.argv[2] === '--version') { console.log(process.env.STAND_IN_VERSION); process.exit(0); }\\nrequire('node:fs').appendFileSync(process.env.RAN_LOG, JSON.stringify(process.argv.slice(2)) + '\\\\n');\\n");
fs.chmodSync(path.join(root, ".bin", "nulladrift"), 0o755);
`;

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

interface Ran {
  status: number | null;
  stderr: string;
  /** Each call of the stand-in CLI, by its arguments. */
  ran: string[][];
  npm: string[][];
  /** Whether a command a hostile value tried to run did run. */
  injected: boolean;
}

async function runScript(script: string, env: Record<string, string>): Promise<Ran> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "nulladrift-integration-")));
  dirs.push(base);
  const bin = join(base, "bin");
  const checkout = join(base, "checkout");
  await mkdir(bin, { recursive: true });
  await mkdir(checkout, { recursive: true });
  await writeFile(join(bin, "npm"), NPM);
  await chmod(join(bin, "npm"), 0o755);
  // A file a glob in the arguments would expand to, were globbing on.
  await writeFile(join(checkout, "GLOBBED"), "");
  await writeFile(join(base, "script.sh"), script.replaceAll("/tmp/nulladrift-results", join(base, "results")));
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", join(base, "script.sh")], {
    cwd: checkout,
    encoding: "utf8",
    env: {
      PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
      HOME: base,
      TMPDIR: base,
      NPM_LOG: join(base, "npm.log"),
      RAN_LOG: join(base, "ran.log"),
      STAND_IN_VERSION: VERSION,
      INJECTED: join(base, "INJECTED"),
      ...env,
    },
  });
  const lines = async (file: string) =>
    (await readFile(join(base, file), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  const injected = await stat(join(base, "INJECTED")).then(
    () => true,
    () => false,
  );
  return { status: result.status, stderr: result.stderr, ran: await lines("ran.log"), npm: await lines("npm.log"), injected };
}

// Each would run `touch "$INJECTED"` if it reached a shell as script text, or as a command substitution.
const HOSTILE_VERSIONS = [`${VERSION}"; touch "$INJECTED"; x="`, `$(touch "$INJECTED")`, `\`touch "$INJECTED"\``, `${VERSION}\ntouch "$INJECTED"`];
const HOSTILE_ARGS = ['--comment; touch "$INJECTED"', '$(touch "$INJECTED")', "`touch $INJECTED`", "--config *", "--lock a|b", '--comment " x'];

describe.skipIf(process.platform === "win32")("the CircleCI orb", () => {
  it("never writes a parameter into the script; version and args arrive as variables", () => {
    expect(ORB_RUN.command).not.toContain("<< parameters.");
    expect(ORB_RUN.environment).toEqual({ NULLADRIFT_VERSION: "<< parameters.version >>", NULLADRIFT_ARGS: "<< parameters.args >>" });
  });

  it("refuses a hostile version before installing anything, and runs none of it", async () => {
    for (const version of HOSTILE_VERSIONS) {
      const run = await runScript(ORB_RUN.command, { NULLADRIFT_VERSION: version, NULLADRIFT_ARGS: "" });
      expect(run.status, version).toBe(2);
      expect(run.injected, version).toBe(false);
      expect(run.npm, version).toEqual([]);
    }
  });

  it("refuses arguments that are not plain options or paths, and runs none of them", async () => {
    for (const args of HOSTILE_ARGS) {
      const run = await runScript(ORB_RUN.command, { NULLADRIFT_VERSION: VERSION, NULLADRIFT_ARGS: args });
      expect(run.status, args).toBe(2);
      expect(run.injected, args).toBe(false);
      expect(run.ran, args).toEqual([]);
    }
  });

  it("passes plain arguments on, one word each", async () => {
    const run = await runScript(ORB_RUN.command, { NULLADRIFT_VERSION: VERSION, NULLADRIFT_ARGS: "--allow-unreachable --timeout 60000 --lock config/mcp.lock" });
    expect(run.status).toBe(0);
    expect(run.ran).toEqual([["check", "--junit", "--allow-unreachable", "--timeout", "60000", "--lock", "config/mcp.lock"]]);
  });

  it("runs on an image pinned by digest", () => {
    expect(ORB.executors.node.docker[0]!.image).toBe("cimg/node:<< parameters.tag >>");
    expect(ORB.executors.node.parameters.tag.default).toMatch(/^22\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  });
});

describe.skipIf(process.platform === "win32")("the GitLab component", () => {
  const script = GITLAB_JOB.script.join("\n").replaceAll("$[[ inputs.junit ]]", "false");

  it("never writes the version or the arguments into the script; they arrive as variables GitLab does not expand", () => {
    expect(GITLAB_JOB.script.join("\n")).not.toMatch(/\$\[\[ inputs\.(version|args) \]\]/);
    expect(GITLAB_JOB.variables).toEqual({
      NULLADRIFT_VERSION: { value: "$[[ inputs.version ]]", expand: false },
      NULLADRIFT_ARGS: { value: "$[[ inputs.args ]]", expand: false },
    });
  });

  it("holds both inputs to a pattern when the component is included", () => {
    const { version, args } = GITLAB_SPEC.spec.inputs;
    expect(version?.regex).toBe("^\\d+\\.\\d+\\.\\d+$");
    const pattern = new RegExp(args!.regex!);
    expect(pattern.test("--allow-unreachable --timeout 60000 --comment")).toBe(true);
    for (const hostile of HOSTILE_ARGS) expect(pattern.test(hostile), hostile).toBe(false);
  });

  it("refuses a hostile version or arguments in the script too, and runs none of them", async () => {
    for (const version of HOSTILE_VERSIONS) {
      const run = await runScript(script, { NULLADRIFT_VERSION: version, NULLADRIFT_ARGS: "" });
      expect(run.status, version).toBe(2);
      expect(run.injected, version).toBe(false);
    }
    for (const args of HOSTILE_ARGS) {
      const run = await runScript(script, { NULLADRIFT_VERSION: VERSION, NULLADRIFT_ARGS: args });
      expect(run.status, args).toBe(2);
      expect(run.injected, args).toBe(false);
      expect(run.ran, args).toEqual([]);
    }
  });

  it("passes plain arguments on, one word each", async () => {
    const run = await runScript(script, { NULLADRIFT_VERSION: VERSION, NULLADRIFT_ARGS: "--allow-unreachable --comment" });
    expect(run.status).toBe(0);
    expect(run.ran).toEqual([["check", "--code-quality", "--allow-unreachable", "--comment"]]);
  });

  it("runs on an image pinned by digest", () => {
    expect(GITLAB_SPEC.spec.inputs["image"]?.default).toMatch(/^node:22\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  });
});

describe("the Bitbucket pipe's image", () => {
  it("runs as a user other than root, set after everything is installed", () => {
    const users = [...DOCKERFILE.matchAll(/^USER\s+(\S+)/gm)].map((match) => match[1]);
    expect(users).toEqual(["node"]);
    expect(DOCKERFILE.lastIndexOf("\nRUN ")).toBeLessThan(DOCKERFILE.indexOf("\nUSER "));
    expect(DOCKERFILE).toMatch(/^FROM node:[\w.-]+@sha256:[0-9a-f]{64}$/m);
  });
});
