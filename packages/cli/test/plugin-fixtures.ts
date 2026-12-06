/**
 * Plugin sources for tests, none of them on the network: git repositories in a temporary folder,
 * read over `file://` (which the collector allows only with NULLADRIFT_TEST_LOCAL_SOURCES), and
 * tarballs and zips built here and served from 127.0.0.1.
 */
import { execFileSync } from "node:child_process";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { deflateRawSync, gzipSync } from "node:zlib";

export type FileSpec = string | Buffer | { symlink: string } | null;

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z" };

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "protocol.file.allow=always", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Writes the files (null deletes one) and commits them; returns the commit id. */
export async function commit(repo: string, files: Record<string, FileSpec>, message = "change"): Promise<string> {
  for (const [path, spec] of Object.entries(files)) {
    const absolute = join(repo, path);
    await rm(absolute, { force: true, recursive: true });
    if (spec === null) continue;
    await mkdir(dirname(absolute), { recursive: true });
    if (typeof spec === "object" && !Buffer.isBuffer(spec)) await symlink(spec.symlink, absolute);
    else await writeFile(absolute, spec);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--allow-empty", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

/** A new repository on `main` with these files in its first commit. */
export async function repository(dir: string, files: Record<string, FileSpec>): Promise<string> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  return commit(dir, files, "first");
}

export function fileUrl(path: string): string {
  return `file://${path}`;
}

/** A marketplace catalogue. */
export function catalogue(name: string, plugins: unknown[]): string {
  return `${JSON.stringify({ name, owner: { name: "Acme" }, plugins }, null, 2)}\n`;
}

/** `.claude/settings.json` (or another settings file) naming a marketplace and enabling plugins. */
export async function settings(root: string, value: unknown, file = ".claude/settings.json"): Promise<void> {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), JSON.stringify(value, null, 2), "utf8");
}

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, "0")}\0`;
}

/** A gzipped ustar tarball with every path under `package/`, as npm publishes one. */
export function tarball(files: Record<string, string | { symlink: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const [path, spec] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    const name = `package/${path}`;
    header.write(name, 0, 100, "utf8");
    header.write(octal(0o644, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    const body = typeof spec === "string" ? Buffer.from(spec, "utf8") : Buffer.alloc(0);
    header.write(octal(body.length, 12), 124);
    header.write(octal(0, 12), 136);
    header.write("        ", 148);
    header.write(typeof spec === "string" ? "0" : "2", 156);
    if (typeof spec !== "string") header.write(spec.symlink, 157, 100, "utf8");
    header.write("ustar\0", 257);
    header.write("00", 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(octal(sum, 7), 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

/** A zip archive, every entry deflated, under one top-level folder as release zips usually are. */
export function zip(files: Record<string, string>, top = "formatter-2.0.0"): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(`${top}/${path}`, "utf8");
    const raw = Buffer.from(text, "utf8");
    const data = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** A server on 127.0.0.1 answering each path from `routes`, which tests can change between runs. */
export async function serve(routes: Map<string, Buffer | string>): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    const body = routes.get(new URL(request.url ?? "/", "http://127.0.0.1").pathname);
    if (body === undefined) return void response.writeHead(404).end();
    response.writeHead(200).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
