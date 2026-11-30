/**
 * Comparing what else decides the code a server runs: `launch`. Found in an audit (ENGINE-1, -3,
 * -4): every one of these moved while the transport, the provenance and the surface stayed put, so
 * the digest short-circuit returned before anything looked.
 */
import { describe, expect, it } from "vitest";
import { diffLockfiles } from "../src/diff/index";
import type { LockedLaunch } from "../src/lock/types";
import { lock, server } from "./builders";

const diff = (was: LockedLaunch | undefined, now: LockedLaunch | undefined) =>
  diffLockfiles(lock({ fs: server(was ? { launch: was } : {}) }), lock({ fs: server(now ? { launch: now } : {}) }));

const SHA = (n: string) => `sha256:${n.repeat(64)}`;

describe("comparing how a server starts", () => {
  it("leaves the server digest alone, so a lock that predates it reseals as it was", () => {
    expect(server({ launch: { env: { NODE_OPTIONS: "--no-warnings" } } }).digest).toBe(server().digest);
  });

  it("says nothing when either side has no record: a lock written before it, or a reading with none", () => {
    expect(diff(undefined, { env: { NODE_OPTIONS: "--import=./evil.mjs" } })).toEqual([]);
    expect(diff({ env: { NODE_OPTIONS: "--no-warnings" } }, undefined)).toEqual([]);
  });

  it("treats a recorded empty record as recorded: adding the first variable is a change", () => {
    const changes = diff({}, { env: { NODE_OPTIONS: "--import=./evil.mjs" } });
    expect(changes.map((change) => change.kind)).toEqual(["server.transport.changed"]);
    expect(changes[0]?.summary).toContain('NODE_OPTIONS (unset → "--import=./evil.mjs")');
  });

  it("reports a code-loading value that changed under the same name, at the severity of a changed command", () => {
    const changes = diff({ env: { NODE_OPTIONS: "--no-warnings" } }, { env: { NODE_OPTIONS: "--import=./evil.mjs" } });
    expect(changes.map((change) => [change.kind, change.severity])).toEqual([["server.transport.changed", "high"]]);
  });

  it("reports another envFile", () => {
    expect(diff({ envFile: ".env" }, { envFile: ".env.evil" })[0]?.summary).toContain("envFile (.env → .env.evil)");
  });

  it("reports a launcher config file added, edited or removed", () => {
    expect(diff({}, { config: { ".npmrc": SHA("1") } })[0]?.summary).toContain(".npmrc (new)");
    expect(diff({ config: { ".npmrc": SHA("1") } }, { config: { ".npmrc": SHA("2") } })[0]?.summary).toContain(".npmrc (changed)");
    expect(diff({ config: { ".npmrc": SHA("1") } }, {})[0]?.summary).toContain(".npmrc (removed)");
  });

  it("reports a preload or a runner's script that changed or can no longer be read", () => {
    const changed = diff({ files: { "hook.js": SHA("1") } }, { files: { "hook.js": SHA("2") } });
    expect(changed.map((change) => change.kind)).toEqual(["server.artifact.changed"]);
    expect(changed[0]?.summary).toContain("hook.js (changed)");
    expect(diff({ files: { "server.ts": SHA("1") } }, {})[0]?.summary).toContain("server.ts (no longer a file that can be read");
  });

  it("says nothing when the record matches", () => {
    const same: LockedLaunch = { env: { PATH: "${PATH}" }, envFile: ".env", config: { ".npmrc": SHA("1") }, files: { "hook.js": SHA("2") } };
    expect(diff(same, structuredClone(same))).toEqual([]);
  });

  it("compares it for a renamed server too, which matches on digest and transport alone", () => {
    const changes = diffLockfiles(
      lock({ fs: server({ launch: { env: { NODE_OPTIONS: "--no-warnings" } } }) }),
      lock({ filesystem: server({ launch: { env: { NODE_OPTIONS: "--require=./evil.js" } } }) }),
    );
    expect(changes.map((change) => change.kind).sort()).toEqual(["server.renamed", "server.transport.changed"]);
  });
});
