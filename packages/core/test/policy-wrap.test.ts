/** Policies that only allow a server started through `nulladrift run`. */
import { describe, expect, it } from "vitest";
import type { PolicyInput } from "../src/policy/model";
import { generatePolicies, comparePolicy, compareCodexRequirements, hasDrift } from "../src/policy/formats";
import { enforcedAsPlain, wrappedCommand, wrapperProblem, wrapPolicyInput } from "../src/policy/wrap";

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

describe("--enforce", () => {
  const enforced = { ...wrapper, enforce: true };
  const memory = ["npx", "-y", "@modelcontextprotocol/server-memory@2.2.2"];

  it("writes run --enforce into each wrapped command, and leaves a remote server as its URL", () => {
    expect(wrappedCommand(enforced, "memory", memory)).toEqual(["npx", "-y", "nulladrift@0.17.0", "run", "--enforce", "--server", "memory", "--lock", "/etc/nulladrift/mcp.lock", "--", ...memory]);
    expect(wrapPolicyInput(input, enforced).allow[1]).toEqual({ name: "remote", url: "https://mcp.example.com/mcp" });
    // Without it, the command is the one 0.17.0 wrote.
    expect(wrappedCommand(wrapper, "memory", memory)).not.toContain("--enforce");
  });

  /** Each client's deployed file, as export writes it, with some servers enforced and some not. */
  const mixed = (client: "claude-code" | "copilot" | "cursor" | "codex") => {
    const both = { plugins: [], refusedPlugins: [], floating: [], ...input, allow: [...input.allow, { name: "notes", command: ["node", "notes.js"] }] } as PolicyInput;
    const plainFile = generatePolicies(wrapPolicyInput(both, wrapper), [client]).files;
    const enforcedFile = generatePolicies(wrapPolicyInput(both, enforced), [client]).files;
    return { both, plainFile, enforcedFile };
  };

  it.each(["claude-code", "copilot"] as const)("reads an enforced %s entry as the plain one, so a plain check matches either", (client) => {
    const { both, enforcedFile } = mixed(client);
    const expected = generatePolicies(wrapPolicyInput(both, wrapper), [client]).files[0]!.content;
    const deployed = JSON.parse(enforcedFile[0]!.content) as { allowedMcpServers: Array<{ serverCommand?: string[] }> };
    // One server enforced, one not: a mixed deployment.
    deployed.allowedMcpServers[0] = JSON.parse(expected).allowedMcpServers[0];
    expect(hasDrift(comparePolicy(client, expected, JSON.stringify(deployed)))).toBe(true);
    expect(hasDrift(comparePolicy(client, expected, JSON.stringify(enforcedAsPlain(client, deployed, wrapper))))).toBe(false);
  });

  it("reads an enforced Cursor pattern as the plain one", () => {
    const { enforcedFile, plainFile } = mixed("cursor");
    const deployed = JSON.parse(enforcedFile.find((file) => file.path.endsWith(".json"))!.content);
    const expected = plainFile.find((file) => file.path.endsWith(".json"))!.content;
    expect(hasDrift(comparePolicy("cursor", expected, JSON.stringify(enforcedAsPlain("cursor", deployed, wrapper))))).toBe(false);
  });

  it("reads an enforced Codex identity as the plain one", () => {
    // TOML parsed the way the CLI parses it, reduced to what compareCodexRequirements reads.
    const identity = (command: string[]) => ({ identity: { command: { executable: command[0], args: command.slice(1).map((value) => ({ match: "exact", value })) } } });
    const expected = { mcp_servers: { memory: identity(wrappedCommand(wrapper, "memory", memory)) } };
    const deployed = { mcp_servers: { memory: identity(wrappedCommand(enforced, "memory", memory)) } };
    expect(hasDrift(compareCodexRequirements(expected, deployed))).toBe(true);
    expect(hasDrift(compareCodexRequirements(expected, enforcedAsPlain("codex", deployed, wrapper)))).toBe(false);
  });

  it("does not read anything else as enforced: another wrapper, or --enforce elsewhere in the command", () => {
    const other = { allowedMcpServers: [{ serverCommand: ["npx", "-y", "other@1.0.0", "run", "--enforce", "--server", "memory"] }, { serverCommand: ["node", "x.js", "run", "--enforce"] }] };
    expect(enforcedAsPlain("claude-code", other, wrapper)).toEqual(other);
  });
});
