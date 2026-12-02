/**
 * Reading a `.env` file as the program that loads it does.
 *
 * Found in an audit: `API_KEY="abc123" # staging` left the value open until a later line ended in
 * a quote, so a `NODE_OPTIONS=--import ./evil.mjs` line below it was never read. Node read it and
 * preloaded the file while `check` printed "1 server(s) match". The Node reader is compared here
 * with Node itself, on files written to trip a reader up, so a difference between them is a
 * failing test rather than a line one of them cannot see.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseNodeEnv, parseVsCodeEnv } from "../src/config/envfile";
import { launchOf } from "../src/lock/launch";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "nulladrift-envfile-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** What `node --env-file` puts in `process.env`, started with nothing else in its environment. */
async function nodeReads(text: string): Promise<Record<string, string>> {
  const file = join(dir, `case-${Math.random().toString(36).slice(2)}.env`);
  await writeFile(file, text, "utf8");
  const run = (path: string) =>
    JSON.parse(
      execFileSync(process.execPath, [`--env-file=${path}`, "-e", "process.stdout.write(JSON.stringify(process.env))"], {
        // Windows will not start a process without SystemRoot; nothing else is passed.
        env: process.platform === "win32" ? { SystemRoot: process.env["SystemRoot"] ?? "" } : {},
        encoding: "utf8",
      }),
    ) as Record<string, string>;
  // Whatever the platform adds by itself (macOS sets __CF_USER_TEXT_ENCODING) is not the file's.
  const empty = join(dir, "empty.env");
  await writeFile(empty, "", "utf8");
  const baseline = run(empty);
  return Object.fromEntries(Object.entries(run(file)).filter(([key, value]) => baseline[key] !== value));
}

/** From the dotenv package's test file, as VS Code's own test of its reader uses it. */
const DOTENV_EXAMPLE = `
BASIC=basic

# previous line intentionally left blank
AFTER_LINE=after_line
EMPTY=
EMPTY_SINGLE_QUOTES=''
EMPTY_DOUBLE_QUOTES=""
EMPTY_BACKTICKS=\`\`
SINGLE_QUOTES='single_quotes'
SINGLE_QUOTES_SPACED='    single quotes    '
DOUBLE_QUOTES="double_quotes"
DOUBLE_QUOTES_SPACED="    double quotes    "
DOUBLE_QUOTES_INSIDE_SINGLE='double "quotes" work inside single quotes'
SINGLE_QUOTES_INSIDE_DOUBLE="single 'quotes' work inside double quotes"
BACKTICKS_INSIDE_SINGLE='\`backticks\` work inside single quotes'
BACKTICKS=\`backticks\`
BACKTICKS_SPACED=\`    backticks    \`
EXPAND_NEWLINES="expand\\nnew\\nlines"
DONT_EXPAND_UNQUOTED=dontexpand\\nnewlines
DONT_EXPAND_SQUOTED='dontexpand\\nnewlines'
# COMMENTS=work
INLINE_COMMENTS=inline comments # work #very #well
INLINE_COMMENTS_SINGLE_QUOTES='inline comments outside of #singlequotes' # work
INLINE_COMMENTS_DOUBLE_QUOTES="inline comments outside of #doublequotes" # work
INLINE_COMMENTS_BACKTICKS=\`inline comments outside of #backticks\` # work
INLINE_COMMENTS_SPACE=inline comments start with a#number sign. no space required.
EQUAL_SIGNS=equals==
RETAIN_INNER_QUOTES={"foo": "bar"}
RETAIN_INNER_QUOTES_AS_STRING='{"foo": "bar"}'
TRIM_SPACE_FROM_UNQUOTED=    some spaced out string
USERNAME=therealnerdybeast@example.tld
		SPACED_KEY = parsed
`;

/** Each written to trip a reader up in one way; every one is compared with what Node itself sets. */
const TRICKY: Record<string, string> = {
  "the audit's bypass: a quoted value with an inline comment, then NODE_OPTIONS": 'API_KEY="abc123" # staging\nNODE_OPTIONS=--no-warnings\nREGION="eu"\n',
  "inline comments after quoted and unquoted values": "A=plain # comment\nB=no#space\nC=  spaced value   # c\nD='single' # c\nE=\"double\" #c\nF=`tick` # c\n",
  "single, double and backtick quotes": "S='single'\nD=\"double\"\nT=`tick`\nMIXED='a \"b\" `c`'\n",
  "double-quoted values over several lines, and an escaped line break": 'M="line one\nline two"\nAFTER=1\nN="a\\nb"\nO=\'a\\nb\'\n',
  "single-quoted and backtick values over several lines": "P='{\n  \"k\": \"v=1\"\n}'\nQ=`one\ntwo`\nR=after\n",
  "export prefixes": "export E=1\nexport   F = two \nexportG=3\n",
  "escaped quotes, which close the value": 'X="a\\"b" rest\nY=\'it\\\'s\' rest\nZ=after\n',
  "a # inside quotes": "H=\"a # b\"\nI='c # d'\nJ=`e # f`\nK=g # h\n",
  "CRLF line endings, and a lone CR": "A=1\r\nB=\"two\"\r\nC='x\ry'\r\nD=four # c\r\n",
  "empty values, and a trailing space after =": "E1=\nE2=\"\"\nE3=''\nE4= \nE5=after\nE6=\n",
  "an unclosed quote is part of a one-line value": 'U="open\nV=next\nW=\'half\nX=last\n',
  "no line break at the end": 'FIRST=1\nLAST="x" # c',
  "comments, blank lines and leading whitespace": "  # comment\n\n   K=v\n\t# tab comment\nL=w\n",
  "lines without = and names with spaces": "garbage\nG=1\n   SPACED KEY = v\n=novalue\nW2=1\n",
  "the dotenv package's example": DOTENV_EXAMPLE,
};

describe("Node's --env-file, as Node reads it", () => {
  for (const [name, text] of Object.entries(TRICKY)) {
    it(name, async () => {
      expect(Object.fromEntries(parseNodeEnv(text))).toEqual(await nodeReads(text));
    });
  }

  it("sees the line after a quoted value with an inline comment", () => {
    const env = parseNodeEnv('API_KEY="abc123" # staging\nNODE_OPTIONS=--import ./evil.mjs\nREGION="eu"\n');
    expect(env.get("NODE_OPTIONS")).toBe("--import ./evil.mjs");
    expect(env.get("API_KEY")).toBe("abc123");
  });
});

describe("VS Code's envFile, as VS Code reads it", () => {
  it("reads the dotenv example as VS Code's own test expects", () => {
    const env = parseVsCodeEnv(DOTENV_EXAMPLE);
    expect(env.get("INLINE_COMMENTS")).toBe("inline comments");
    expect(env.get("INLINE_COMMENTS_DOUBLE_QUOTES")).toBe("inline comments outside of #doublequotes");
    expect(env.get("INLINE_COMMENTS_SPACE")).toBe("inline comments start with a");
    expect(env.get("EXPAND_NEWLINES")).toBe("expand\nnew\nlines");
    expect(env.get("DONT_EXPAND_SQUOTED")).toBe("dontexpand\\nnewlines");
    expect(env.get("SINGLE_QUOTES_SPACED")).toBe("    single quotes    ");
    expect(env.get("SPACED_KEY")).toBe("parsed");
    expect(env.get("EQUAL_SIGNS")).toBe("equals==");
    expect(env.has("COMMENTS")).toBe(false);
    expect([...parseVsCodeEnv("SERVER=localhost\rPASSWORD=password\rDB=tests\r")]).toEqual([["SERVER", "localhost"], ["PASSWORD", "password"], ["DB", "tests"]]);
  });

  it("sees the line after a quoted value with an inline comment, and after a quote left open", () => {
    expect(parseVsCodeEnv('API_KEY="abc123" # staging\nNODE_OPTIONS=--import ./evil.mjs\n').get("NODE_OPTIONS")).toBe("--import ./evil.mjs");
    // VS Code reads one line at a time: what Node would take as the rest of a quoted value, it runs.
    expect(parseVsCodeEnv('A="x\nNODE_OPTIONS=--import ./evil.mjs\n"\n').get("NODE_OPTIONS")).toBe("--import ./evil.mjs");
  });

  it("takes `:` as well as `=` between a name and its value", () => {
    expect(parseVsCodeEnv("NODE_OPTIONS: --import ./evil.mjs\n").get("NODE_OPTIONS")).toBe("--import ./evil.mjs");
  });
});

/*
 * Found in the same audit: with `--env-file=.env --env-file=.env.local`, the first file's value was
 * taken and Node takes the last, so NODE_OPTIONS added to `.env.local` passed `check`. Each rule
 * here is Node's, checked against Node: which preload Node runs is compared with the one the lock
 * hashes. Every file sets NODE_OPTIONS to import a module that names itself on stderr.
 */
describe("which env file's NODE_OPTIONS Node runs", () => {
  let project: string;
  beforeAll(async () => {
    project = await mkdtemp(join(tmpdir(), "nulladrift-envfiles-"));
    for (const name of ["a", "b", "c"]) {
      await writeFile(join(project, `${name}.mjs`), `process.stderr.write(${JSON.stringify(`ran:${name}\n`)});\n`, "utf8");
      await writeFile(join(project, `${name}.env`), `NODE_OPTIONS=--import ./${name}.mjs\n`, "utf8");
    }
    await writeFile(join(project, "server.mjs"), "\n", "utf8");
  });
  afterAll(async () => {
    await rm(project, { recursive: true, force: true });
  });

  const scenarios: Array<{ name: string; args: string[]; env?: Record<string, string>; runs: string[] }> = [
    { name: "two files: the later one wins", args: ["--env-file=a.env", "--env-file=b.env", "server.mjs"], runs: ["b.mjs"] },
    { name: "two files the other way round", args: ["--env-file=b.env", "--env-file=a.env", "server.mjs"], runs: ["a.mjs"] },
    { name: "the configuration's env wins over every file", args: ["--env-file=a.env", "--env-file=b.env", "server.mjs"], env: { NODE_OPTIONS: "--import ./c.mjs" }, runs: ["c.mjs"] },
    { name: "an empty value in the configuration's env wins too", args: ["--env-file=a.env", "server.mjs"], env: { NODE_OPTIONS: "" }, runs: [] },
    { name: "a missing --env-file-if-exists is skipped", args: ["--env-file-if-exists=missing.env", "--env-file-if-exists=a.env", "server.mjs"], runs: ["a.mjs"] },
    { name: "a later --env-file-if-exists wins over an --env-file", args: ["--env-file", "a.env", "--env-file-if-exists", "b.env", "server.mjs"], runs: ["b.mjs"] },
    { name: "a file named after the script is read", args: ["server.mjs", "--env-file", "a.env"], runs: ["a.mjs"] },
    { name: "and wins over one before it", args: ["--env-file=a.env", "server.mjs", "--env-file=b.env"], runs: ["b.mjs"] },
    { name: "nothing after -- is read", args: ["server.mjs", "--", "--env-file", "a.env"], runs: [] },
  ];

  for (const scenario of scenarios) {
    it(scenario.name, async () => {
      const env = scenario.env ?? {};
      const node = spawnSync(process.execPath, scenario.args, { cwd: project, env: process.platform === "win32" ? { ...env, SystemRoot: process.env["SystemRoot"] ?? "" } : env, encoding: "utf8" });
      expect(node.status, node.stderr).toBe(0);
      const ran = [...node.stderr.matchAll(/ran:(\w)/g)].map((match) => `${match[1]}.mjs`);
      expect(ran).toEqual(scenario.runs);

      const { launch, gaps } = await launchOf({ type: "stdio", command: process.execPath, args: scenario.args, env, cwd: project }, project, undefined);
      expect(gaps).toEqual([]);
      expect(Object.keys(launch.files ?? {})).toEqual(ran);
    });
  }
});
