/**
 * A lock written before a credential was left out, compared with one written after.
 *
 * Redaction gets stronger between releases. A server whose arguments an earlier release stored
 * with a key in them is reached exactly as before, but the fresh entry holds `REDACTED` where the
 * lock holds the key. Compared as they stand, that was "the server is reached differently than
 * when it was pinned", at high severity, and the change carried the key on its `before` side to
 * the terminal, `--json`, the pull request comment and the control plane.
 */
import { describe, expect, it } from "vitest";
import { REDACTED } from "../src/lock/credentials";
import { diffLockfiles } from "../src/diff";
import { serversThatShippedNothing, type Change } from "../src/diff/types";
import type { LockedStdioTransport, LockedTransport } from "../src/lock/types";
import { lock, server } from "./builders";

const KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

function diff(before: LockedTransport, after: LockedTransport): Change[] {
  return diffLockfiles(lock({ s: server({ transport: before }) }), lock({ s: server({ transport: after }) }));
}

const stdio = (args: string[], extra: Partial<LockedStdioTransport> = {}): LockedStdioTransport => ({ type: "stdio", command: "npx", args, ...extra });

describe("a lock holding a credential that is now left out", () => {
  it("is one low change that says so, and never shows the credential", () => {
    const changes = diff(stdio(["-y", "srv", "--aws-secret-access-key", KEY]), stdio(["-y", "srv", "--aws-secret-access-key", REDACTED]));
    expect(changes.map((c) => [c.kind, c.severity])).toEqual([["server.transport.changed", "low"]]);
    expect(changes[0]!.summary).toContain("credential");
    expect(changes[0]!.summary).toContain("rotate");
    expect(JSON.stringify(changes)).not.toContain(KEY);
  });

  it("covers a command, a cwd and a server address as well as the arguments", () => {
    const command = diff({ type: "stdio", command: "npx -y srv --api-key S3cretPassw0rd99" }, { type: "stdio", command: `npx -y srv --api-key ${REDACTED}` });
    expect(command.map((c) => c.severity)).toEqual(["low"]);
    const address = diff({ type: "http", url: "http://127.0.0.1:9/mcp;token=S3cretPassw0rd" }, { type: "http", url: `http://127.0.0.1:9/mcp;token=${REDACTED}` });
    expect(address.map((c) => c.severity)).toEqual(["low"]);
    expect(JSON.stringify([...command, ...address])).not.toContain("S3cret");
  });

  it("is not counted as a server that changed without shipping", () => {
    const changes = diff(stdio(["--password", "hunter2/Secret"]), stdio(["--password", REDACTED]));
    expect(serversThatShippedNothing(changes)).toEqual([]);
  });

  it("is still a high change when anything else about the launch moved, with the credential left out of what it shows", () => {
    const changes = diff(stdio(["-y", "srv", "--aws-secret-access-key", KEY]), stdio(["-y", "other-srv", "--aws-secret-access-key", REDACTED]));
    expect(changes.map((c) => [c.kind, c.severity])).toEqual([["server.transport.changed", "high"]]);
    expect(changes[0]!.before).toEqual(stdio(["-y", "srv", "--aws-secret-access-key", REDACTED]));
    expect(JSON.stringify(changes)).not.toContain(KEY);
  });

  it("is a high change when the lock left a value out that the config now writes as something else", () => {
    // Not redaction catching up: the lock says REDACTED and the fresh entry has a value this release keeps.
    const changes = diff(stdio(["--token", REDACTED]), stdio(["--token", "./token.txt"]));
    expect(changes.map((c) => c.severity)).toEqual(["high"]);
  });
});
