/**
 * Reading a commit out of a git repository without running anything in it.
 *
 * Each fetch goes into a new bare repository in a temporary directory, and nothing is ever checked
 * out. The tree is listed with `ls-tree` and each blob is read with `cat-file`, so:
 * - no hook can run: the repository is ours and empty, and `core.hooksPath` points at nothing;
 * - no filter runs, LFS's included, because filters run on checkout: an LFS file is hashed as its
 *   pointer, which is what Claude Code checks out too, since it never downloads LFS content;
 * - no submodule is fetched: a submodule is a commit id in the tree, pinned as that and reported;
 * - a symbolic link is a blob holding its target, never a link on disk that something could follow;
 * - no path in the tree can choose where anything is written, since nothing is written.
 *
 * git is run as a child process with no shell, a timeout, prompts off, redirects not followed and the
 * protocols limited to https, http and ssh. A token, where one is used, goes in an environment variable git reads as
 * config, never on the command line, where any process on the machine can read it.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TreeEntry } from "./tree";

export class GitError extends Error {}

export interface GitOptions {
  timeoutMs: number;
  /** Lets git read `file://` repositories. Tests only: see `localSourcesAllowed`. */
  allowFile?: boolean;
  /** `Authorization` header for the remote's origin, from a token in the environment. Never logged. */
  authorization?: { origin: string; header: string };
}

/** The most a single git command may print before it is stopped. A tree listing of a large monorepo fits. */
const MAX_OUTPUT_BYTES = 320 * 1024 * 1024;
const EMPTY_HOOKS = process.platform === "win32" ? "NUL" : "/dev/null";

/** Config that holds for every command: nothing in a fetched repository may run or reach further. */
const SAFE_CONFIG = [
  `core.hooksPath=${EMPTY_HOOKS}`,
  "core.fsmonitor=false",
  "core.symlinks=false",
  "submodule.recurse=false",
  "fetch.recurseSubmodules=false",
  "protocol.ext.allow=never",
  "filter.lfs.smudge=",
  "filter.lfs.process=",
  "filter.lfs.required=false",
  /*
   * A redirect is not followed, so the address fetched is the one checked as written (`gitRemote`).
   * A remote that answers with one fails the fetch, and says so.
   */
  "http.followRedirects=false",
  "http.lowSpeedLimit=1000",
  "http.lowSpeedTime=30",
  "credential.interactive=never",
];

function gitEnv(options: GitOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
    GIT_ALLOW_PROTOCOL: options.allowFile ? "https:http:ssh:file" : "https:http:ssh",
    /*
     * The machine's own git config still applies, system and global: that is where a credential
     * helper, a proxy or a corporate CA lives, and none of it is the fetched repository's to set.
     * The repository's config is ours and empty, and the `-c` settings above override what matters.
     */
    GIT_NO_REPLACE_OBJECTS: "1",
    LC_ALL: "C",
  };
  // An askpass program would prompt; with none, a credential git cannot find is a failure, not a wait.
  delete env["GIT_ASKPASS"];
  delete env["SSH_ASKPASS"];
  if (options.authorization) {
    env["GIT_CONFIG_COUNT"] = "1";
    env["GIT_CONFIG_KEY_0"] = `http.${options.authorization.origin}/.extraheader`;
    env["GIT_CONFIG_VALUE_0"] = `AUTHORIZATION: ${options.authorization.header}`;
  }
  return env;
}

/** Runs git with the safe config, returning stdout, or throwing with the first line of stderr. */
export function runGit(args: string[], options: GitOptions & { cwd?: string; input?: Buffer }): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", [...SAFE_CONFIG.flatMap((setting) => ["-c", setting]), ...args], {
      cwd: options.cwd,
      env: gitEnv(options),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    let outBytes = 0;
    let err = "";
    let settled = false;
    const finish = (error: Error | undefined, value?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolvePromise(value ?? Buffer.alloc(0));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new GitError(`git ${args[0]} took longer than ${Math.round(options.timeoutMs / 1000)}s`));
    }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_OUTPUT_BYTES) {
        child.kill("SIGKILL");
        finish(new GitError(`git ${args[0]} printed more than ${MAX_OUTPUT_BYTES / (1024 * 1024)} MB`));
        return;
      }
      out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (err.length < 8192) err += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish(new GitError(code === "ENOENT" ? "git is not installed, and it is needed to read a plugin from a git repository" : `could not run git: ${error.message}`));
    });
    child.on("close", (code) => {
      if (code === 0) finish(undefined, Buffer.concat(out, outBytes));
      else finish(new GitError(gitReason(err) ?? `git ${args[0]} failed (exit ${code ?? "signal"})`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
  });
}

/** The line of git's stderr that says what went wrong, with any URL's userinfo taken out. */
function gitReason(stderr: string): string | undefined {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("hint:"));
  const fatal = lines.find((line) => line.startsWith("fatal:") || line.startsWith("error:")) ?? lines[0];
  if (fatal !== undefined && /returned error: 30[12378]\b/.test(fatal)) {
    return "the remote answered with a redirect, which is not followed: give the address it redirects to";
  }
  return fatal?.replace(/\/\/[^/@\s]+@/g, "//").slice(0, 300);
}

/** A temporary bare repository, removed by `dispose`. */
export interface Scratch {
  dir: string;
  dispose: () => Promise<void>;
}

export async function scratchRepository(options: GitOptions): Promise<Scratch> {
  const dir = await mkdtemp(join(tmpdir(), "nulladrift-plugin-"));
  try {
    await runGit(["init", "--bare", "--quiet", dir], options);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { dir, dispose: () => rm(dir, { recursive: true, force: true }) };
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * Fetches one commit, shallow, and returns its id.
 *
 * `want` is a full commit id, a branch or tag, or nothing for the remote's default branch. A commit
 * id is fetched by itself, which GitHub, GitLab and Bitbucket allow; where a server refuses that and
 * a `ref` was given too, the ref is fetched in full and the commit looked for in it, as Claude Code
 * does on AWS CodeCommit.
 */
export async function fetchCommit(repo: string, url: string, want: { sha?: string; ref?: string }, options: GitOptions): Promise<string> {
  // `--` before the URL, and the URL refused if it reads as an option: a remote called `--upload-pack=...` runs it.
  if (url.startsWith("-")) throw new GitError(`refusing the git URL ${JSON.stringify(url)}: it reads as an option`);
  const base = ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head"];
  if (want.sha !== undefined) {
    if (!FULL_SHA.test(want.sha)) throw new GitError(`sha ${JSON.stringify(want.sha)} is not a full 40-character commit id`);
    try {
      await runGit([...base, "--depth=1", "--", url, `${want.sha}:refs/nulladrift/want`], { ...options, cwd: repo });
      return await commitOf(repo, "refs/nulladrift/want", options);
    } catch (error) {
      if (want.ref === undefined) throw error;
      await runGit([...base, "--", url, `${refspecSource(want.ref)}:refs/nulladrift/ref`], { ...options, cwd: repo });
      await runGit(["cat-file", "-e", `${want.sha}^{commit}`], { ...options, cwd: repo }).catch(() => {
        throw new GitError(`commit ${want.sha} is not reachable from ${want.ref}`);
      });
      return want.sha;
    }
  }
  const source = want.ref === undefined ? "HEAD" : refspecSource(want.ref);
  await runGit([...base, "--depth=1", "--", url, `${source}:refs/nulladrift/want`], { ...options, cwd: repo });
  return commitOf(repo, "refs/nulladrift/want", options);
}

/** A ref as the source side of a refspec. A ref cannot start with `-` or hold a `:`, which would make it something else. */
function refspecSource(ref: string): string {
  if (ref.startsWith("-") || ref.includes(":") || ref.includes("..") || /[\s~^?*[\\]/.test(ref) || ref.length === 0) {
    throw new GitError(`ref ${JSON.stringify(ref)} is not a branch, tag or commit name`);
  }
  return ref;
}

async function commitOf(repo: string, ref: string, options: GitOptions): Promise<string> {
  const out = (await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { ...options, cwd: repo })).toString("utf8").trim();
  if (!FULL_SHA.test(out)) throw new GitError(`could not read the commit that was fetched`);
  return out;
}

/** A tree entry as `ls-tree` lists it; a file still has to be read with `loadFiles`. */
export type ListedEntry =
  | { path: string; kind: "file"; size: number; object: string }
  | { path: string; kind: "symlink"; object: string; size: number }
  | { path: string; kind: "submodule"; commit: string };

/** Every entry in a commit's tree, recursively: blobs as files or links, gitlinks as submodules. */
export async function listTree(repo: string, commit: string, options: GitOptions): Promise<ListedEntry[]> {
  const out = await runGit(["ls-tree", "-r", "-z", "--full-tree", "-l", commit], { ...options, cwd: repo });
  const entries: ListedEntry[] = [];
  for (const record of out.toString("utf8").split("\0")) {
    if (record.length === 0) continue;
    // `<mode> SP <type> SP <object> SP+ <size> TAB <path>`
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, object, size] = record.slice(0, tab).split(/ +/);
    const path = record.slice(tab + 1);
    if (mode === undefined || type === undefined || object === undefined || !FULL_SHA.test(object)) continue;
    if (type === "commit") entries.push({ path, kind: "submodule", commit: object });
    else if (type === "blob") entries.push({ path, kind: mode === "120000" ? "symlink" : "file", object, size: Number(size) || 0 });
  }
  return entries;
}

/**
 * The contents of the files and links among `entries`, read in one `cat-file --batch`, after their
 * count and total size are checked against the caps, so a repository cannot make this read more
 * than a plugin weighs.
 */
export async function loadFiles(repo: string, entries: readonly ListedEntry[], options: GitOptions & { maxFiles: number; maxBytes: number }): Promise<TreeEntry[]> {
  const blobs = entries.filter((entry): entry is Extract<ListedEntry, { object: string }> => entry.kind !== "submodule");
  if (blobs.length > options.maxFiles) throw new GitError(`has more than ${options.maxFiles} files`);
  const total = blobs.reduce((sum, entry) => sum + entry.size, 0);
  if (total > options.maxBytes) throw new GitError(`is larger than ${Math.round(options.maxBytes / (1024 * 1024))} MB`);
  if (blobs.some((entry) => entry.kind === "symlink" && entry.size > 4096)) throw new GitError("has a symbolic link with a target longer than 4 KB");

  const objects = [...new Set(blobs.map((entry) => entry.object))];
  const contents = objects.length > 0 ? await catFileBatch(repo, objects, options) : new Map<string, Buffer>();
  const content = (object: string): Buffer => {
    const found = contents.get(object);
    if (found === undefined) throw new GitError(`object ${object} could not be read`);
    return found;
  };
  return entries.map((entry): TreeEntry => {
    switch (entry.kind) {
      case "submodule":
        return entry;
      case "symlink":
        return { path: entry.path, kind: "symlink", target: content(entry.object).toString("utf8") };
      case "file": {
        const bytes = content(entry.object);
        return { path: entry.path, kind: "file", size: bytes.length, read: async () => bytes };
      }
    }
  });
}

/** `git cat-file --batch`: `<oid> SP <type> SP <size> LF <contents> LF` for each object asked for. */
async function catFileBatch(repo: string, objects: readonly string[], options: GitOptions): Promise<Map<string, Buffer>> {
  const out = await runGit(["cat-file", "--batch"], { ...options, cwd: repo, input: Buffer.from(`${objects.join("\n")}\n`, "utf8") });
  const found = new Map<string, Buffer>();
  let at = 0;
  while (at < out.length) {
    const newline = out.indexOf(0x0a, at);
    if (newline < 0) break;
    const [object, type, size] = out.subarray(at, newline).toString("utf8").split(" ");
    if (type === "missing" || object === undefined || size === undefined) {
      at = newline + 1;
      continue;
    }
    const length = Number(size);
    const start = newline + 1;
    found.set(object, Buffer.from(out.subarray(start, start + length)));
    at = start + length + 1;
  }
  return found;
}

/** One blob's contents, such as a marketplace file, read without listing the tree. */
export async function readPath(repo: string, commit: string, path: string, options: GitOptions): Promise<Buffer | undefined> {
  const listed = (await runGit(["ls-tree", "-z", "-l", commit, "--", path], { ...options, cwd: repo })).toString("utf8").split("\0")[0];
  if (!listed) return undefined;
  const tab = listed.indexOf("\t");
  const [mode, type, object, size] = listed.slice(0, tab).split(/ +/);
  if (type !== "blob" || mode === "120000" || object === undefined || !FULL_SHA.test(object)) return undefined;
  if ((Number(size) || 0) > MAX_MARKETPLACE_BYTES) throw new GitError(`${path} is larger than ${MAX_MARKETPLACE_BYTES / (1024 * 1024)} MB`);
  return (await catFileBatch(repo, [object], options)).get(object);
}

/** Claude Code refuses a `marketplace.json` past 5 MiB from a URL; the same cap holds here. */
export const MAX_MARKETPLACE_BYTES = 5 * 1024 * 1024;
