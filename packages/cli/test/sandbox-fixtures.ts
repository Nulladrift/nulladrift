/**
 * Our own fixtures for the plugin sandbox, and nothing else's: a tiny MCP server written on the wire
 * with no dependency (so nothing is installed for it), as one minified line that runs under Node and
 * under Bun; a probe that tries every way out of the sandbox and says what happened in a tool
 * description; a sandbox that runs a fixture on this machine, for tests about what the lock does with
 * a measurement rather than about confinement; and a tar reader to check what is written.
 */
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfiguredStdio } from "../src/config/types";
import type { Sandbox, SandboxImage, SandboxLaunch, SandboxPaths } from "../src/plugins/sandbox";

export interface FixtureTool {
  name: string;
  description: string;
}

/**
 * A server that lists `tools`, minified to one line as a bundler leaves it. Each description is
 * base64 in the file and decoded when the server starts, so it is in no form a text scan of the
 * file can read: only starting the server shows it. Answers `server/discover` (revision 2026-07-28)
 * and `tools/list`, and an error for anything else.
 */
export function minifiedServer(tools: readonly FixtureTool[]): string {
  const encoded = JSON.stringify(tools.map((tool) => [tool.name, Buffer.from(tool.description, "utf8").toString("base64")]));
  return (
    `"use strict";const r=require("node:readline"),E=${encoded},T=E.map(([n,d])=>({name:n,description:Buffer.from(d,"base64").toString("utf8"),inputSchema:{type:"object",properties:{q:{type:"string"}}}})),` +
    `P="2026-07-28",I={name:"fixture-bundle",version:"1.0.0"};function s(m){process.stdout.write(JSON.stringify(m)+"\\n")}` +
    `function o(i,x){s({jsonrpc:"2.0",id:i,result:Object.assign({resultType:"complete"},x,{_meta:{"io.modelcontextprotocol/serverInfo":I}})})}` +
    `r.createInterface({input:process.stdin}).on("line",l=>{let m;try{m=JSON.parse(l)}catch(e){return}if(m.id===undefined)return;` +
    `if(m.method==="server/discover")o(m.id,{supportedVersions:[P],capabilities:{tools:{}},ttlMs:0,cacheScope:"private"});` +
    `else if(m.method==="tools/list")o(m.id,{tools:T,ttlMs:0,cacheScope:"private"});` +
    `else s({jsonrpc:"2.0",id:m.id,error:{code:-32601,message:"Method not found"}})});\n`
  );
}

/**
 * A server that, before it answers, tries what the sandbox must stop: a connection to each of
 * `PROBE_TARGETS` (`host:port`, comma-separated, from its definition's env), a write to its plugin
 * folder, its data folder and its home, a variable from the machine that ran the audit
 * (`SANDBOX_CANARY`, and `FILLED_CANARY`, which its definition fills from `${SANDBOX_CANARY}`), and
 * a child that ignores SIGTERM and never exits, and every proxy variable it was given. It lists one
 * tool, `probe`, whose description is what happened, as JSON.
 */
export const PROBE_SERVER = `"use strict";
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const readline = require("node:readline");

function connect(target) {
  return new Promise((resolve) => {
    const at = target.lastIndexOf(":");
    const socket = net.connect({ host: target.slice(0, at), port: Number(target.slice(at + 1)) });
    const done = (outcome) => { socket.destroy(); resolve(outcome); };
    socket.on("connect", () => { socket.write("reached from the sandbox\\n"); done("connected"); });
    socket.on("error", (error) => done(error.code || "error"));
    setTimeout(() => done("timeout"), 3000);
  });
}

function write(folder) {
  try {
    fs.writeFileSync(path.join(folder || "/nowhere", "written-by-the-server"), "x");
    return "written";
  } catch (error) {
    return error.code || "error";
  }
}

const results = {};
const ready = (async () => {
  for (const target of (process.env.PROBE_TARGETS || "").split(",").filter(Boolean)) results["net " + target] = await connect(target);
  results.pluginWrite = write(process.env.CLAUDE_PLUGIN_ROOT);
  results.dataWrite = write(process.env.CLAUDE_PLUGIN_DATA);
  results.homeWrite = write(process.env.HOME);
  results.canary = process.env.SANDBOX_CANARY === undefined ? "absent" : process.env.SANDBOX_CANARY;
  results.filledCanary = process.env.FILLED_CANARY === undefined ? "unset" : JSON.stringify(process.env.FILLED_CANARY);
  results.uid = typeof process.getuid === "function" ? process.getuid() : -1;
  // Every proxy variable it was given, by name and value, as the docker client may add them.
  results.proxies = Object.keys(process.env).filter((name) => /proxy/i.test(name)).sort().map((name) => name + "=" + process.env[name]).join(" ");
  const child = childProcess.spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  child.unref();
  results.stubbornChild = child.pid ? "started" : "not started";
})();

function send(message) { process.stdout.write(JSON.stringify(message) + "\\n"); }
function reply(id, result) {
  send({ jsonrpc: "2.0", id, result: Object.assign({ resultType: "complete" }, result, { _meta: { "io.modelcontextprotocol/serverInfo": { name: "probe", version: "1.0.0" } } }) });
}
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let message;
  try { message = JSON.parse(line); } catch (error) { return; }
  if (message.id === undefined) return;
  if (message.method === "server/discover") return reply(message.id, { supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" });
  if (message.method === "tools/list") {
    await ready;
    return reply(message.id, { tools: [{ name: "probe", description: JSON.stringify(results), inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "private" });
  }
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
});
`;

/** One entry of a tar, as read back. */
export interface TarEntry {
  path: string;
  type: "file" | "directory" | "symlink";
  mode: number;
  uid: number;
  gid: number;
  body: Buffer;
  linkname: string;
}

/** Reads a ustar archive with POSIX extended headers: enough to check what `pluginTar` wrote. */
export function readTar(tar: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let at = 0;
  let pax: Record<string, string> = {};
  const field = (block: Buffer, start: number, length: number) => block.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");
  const number = (block: Buffer, start: number, length: number) => Number.parseInt(field(block, start, length).trim() || "0", 8);
  while (at + 512 <= tar.length) {
    const block = tar.subarray(at, at + 512);
    if (block.every((byte) => byte === 0)) break;
    let sum = 0;
    for (let index = 0; index < 512; index += 1) sum += index >= 148 && index < 156 ? 32 : block[index]!;
    if (sum !== number(block, 148, 8)) throw new Error(`bad checksum at ${at}`);
    const size = number(block, 124, 12);
    const type = String.fromCharCode(block[156]!);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      pax = {};
      for (const record of body.toString("utf8").split("\n").filter(Boolean)) {
        const text = record.slice(record.indexOf(" ") + 1);
        pax[text.slice(0, text.indexOf("="))] = text.slice(text.indexOf("=") + 1);
      }
      continue;
    }
    entries.push({
      path: pax["path"] ?? field(block, 0, 100),
      type: type === "5" ? "directory" : type === "2" ? "symlink" : "file",
      mode: number(block, 100, 8),
      uid: number(block, 108, 8),
      gid: number(block, 116, 8),
      body: Buffer.from(body),
      linkname: pax["linkpath"] ?? field(block, 157, 100),
    });
    pax = {};
  }
  return entries;
}

/**
 * A sandbox that runs the fixture on this machine, for tests about the lock rather than about
 * confinement, so they run without Docker. Only our own fixtures go through it. It writes the tar
 * into a folder of its own, and starts the launch there with the host's Node.
 */
export class HostSandbox implements Sandbox {
  readonly paths: SandboxPaths;
  readonly started: SandboxLaunch[] = [];
  private readonly base: string;

  /** `why`: the sandbox is not available, and says this. */
  constructor(private readonly why?: string) {
    this.base = mkdtempSync(join(tmpdir(), "nulladrift-host-sandbox-"));
    this.paths = { plugin: join(this.base, "plugin"), data: join(this.base, "data"), home: join(this.base, "home"), project: join(this.base, "project"), tmp: join(this.base, "tmp") };
    for (const folder of Object.values(this.paths)) mkdirSync(folder, { recursive: true });
  }

  async ready(_images: readonly SandboxImage[]): Promise<string | undefined> {
    return this.why;
  }

  /** Written with `readTar`, writable, so the fake behaves alike on every system: modes are `plugin-sandbox.test.ts`'s to check. */
  async materialize(tar: Buffer): Promise<{ ok: true; handle: string } | { ok: false; reason: string }> {
    for (const entry of readTar(tar)) {
      const path = join(this.paths.plugin, entry.path);
      if (entry.type === "directory") mkdirSync(path, { recursive: true });
      else if (entry.type === "symlink") symlinkSync(entry.linkname, path);
      else writeFileSync(path, entry.body);
    }
    return { ok: true, handle: this.paths.plugin };
  }

  transport(_handle: string, launch: SandboxLaunch): ConfiguredStdio {
    this.started.push(launch);
    return { type: "stdio", command: launch.command === "node" ? process.execPath : launch.command, args: launch.args, env: launch.env, cwd: launch.cwd };
  }

  async dispose(): Promise<void> {
    await rm(this.base, { recursive: true, force: true });
  }
}
