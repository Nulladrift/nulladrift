/** Policies that only allow a server started through `nulladrift run`. */
import { describe, expect, it } from "vitest";
import type { PolicyInput } from "../src/policy/model";
import { wrappedCommand, wrapperProblem, wrapPolicyInput } from "../src/policy/wrap";

const wrapper = { command: ["npx", "-y", "nulladrift@0.17.0"], lock: "/etc/nulladrift/mcp.lock" };
const input: PolicyInput = {
  allow: [
    { name: "memory", command: ["npx", "-y", "@modelcontextprotocol/server-memory@2.2.2"] },
    { name: "remote", url: "https://mcp.example.com/mcp" },
  ],
  deny: [{ name: "bad", command: ["node", "bad.js"] }],
  skipped: [{ server: "secret", reason: "a credential" }],
};

describe("wrapPolicyInput", () => {
  it("wraps every approved stdio server, leaves a remote one as its URL, and keeps what was skipped", () => {
    const wrapped = wrapPolicyInput(input, wrapper);
    expect(wrapped.allow).toEqual([
      { name: "memory", command: wrappedCommand(wrapper, "memory", ["npx", "-y", "@modelcontextprotocol/server-memory@2.2.2"]) },
      { name: "remote", url: "https://mcp.example.com/mcp" },
    ]);
    expect(wrapped.allow[0]?.command?.slice(0, 9)).toEqual(["npx", "-y", "nulladrift@0.17.0", "run", "--server", "memory", "--lock", "/etc/nulladrift/mcp.lock", "--"]);
    expect(wrapped.skipped).toEqual(input.skipped);
  });

  it("refuses a denied server both bare and wrapped, so the wrapper is no way round a denylist", () => {
    expect(wrapPolicyInput(input, wrapper).deny).toEqual([
      { name: "bad", command: ["node", "bad.js"] },
      { name: "bad", command: wrappedCommand(wrapper, "bad", ["node", "bad.js"]) },
    ]);
  });
});

describe("wrapperProblem", () => {
  it("accepts an absolute lock path on any platform", () => {
    expect(wrapperProblem(wrapper)).toBeUndefined();
    expect(wrapperProblem({ ...wrapper, lock: "C:\\ProgramData\\nulladrift\\mcp.lock" })).toBeUndefined();
  });

  it.each([
    ["a relative lock", { ...wrapper, lock: "mcp.lock" }, /absolute/],
    ["a variable in the lock path", { ...wrapper, lock: "/home/${USER}/mcp.lock" }, /variable/],
    ["an empty command", { ...wrapper, command: [] }, /empty/],
  ])("refuses %s", (_, candidate, message) => {
    expect(wrapperProblem(candidate)).toMatch(message);
  });
});
