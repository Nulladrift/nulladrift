/**
 * Policies that require the launch wrapper.
 *
 * `nulladrift run --server <name> --lock <path> -- <command>` starts a server and compares, while
 * it runs, what started with what `mcp.lock` pins (see the collector's `commands/run.ts`). On its
 * own a developer can leave it out of their config. Written into the allowlist instead of the bare
 * command, the client refuses the server unless it starts through the wrapper, because the clients
 * that compare commands compare every argument.
 *
 * Stdio only: a remote server is reached, not started, so its entry stays its URL.
 *
 * With `enforce`, each command starts the wrapper as `run --enforce`, which refuses a launch that
 * differs from the lock and withholds what the server lists that the lock does not approve.
 */
import { REDACTED } from "../lock/credentials";
import type { PolicyClient, PolicyEntry, PolicyInput } from "./model";

export interface Wrapper {
  /** How the wrapper starts on every machine the policy reaches: `["npx", "-y", "nulladrift@0.17.0"]`. */
  command: readonly string[];
  /** The lock the wrapper reads, at the same absolute path on every machine. */
  lock: string;
  /** Start it as `run --enforce`. */
  enforce?: boolean;
}

const VARIABLE = /\$[{A-Za-z_]/;

/** Why a policy cannot name this wrapper exactly, or nothing when it can. */
export function wrapperProblem(wrapper: Wrapper): string | undefined {
  if (wrapper.command.length === 0 || wrapper.command.some((part) => part.trim() === "")) return "the wrapper command is empty";
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(wrapper.lock)) return "the wrapper's lock must be an absolute path, the same on every machine: a relative one is read from wherever the client starts the server";
  const parts = [...wrapper.command, wrapper.lock];
  if (parts.some((part) => VARIABLE.test(part))) return "the wrapper command or lock path uses a variable, which clients expand before matching";
  if (parts.some((part) => part.includes(REDACTED))) return "the wrapper command holds a redacted value";
  return undefined;
}

/** The command a client starts for `name` when the wrapper is required. */
export function wrappedCommand(wrapper: Wrapper, name: string, command: readonly string[]): string[] {
  return [...wrapper.command, "run", ...(wrapper.enforce === true ? ["--enforce"] : []), "--server", name, "--lock", wrapper.lock, "--", ...command];
}

function wrap(wrapper: Wrapper, entry: PolicyEntry): PolicyEntry {
  return entry.command === undefined ? entry : { ...entry, command: wrappedCommand(wrapper, entry.name, entry.command) };
}

/** Why a stdio server a plugin brings cannot be allowed when the wrapper is required. */
export const PLUGIN_SERVER_UNWRAPPABLE =
  "its plugin defines the command that starts it, which cannot be changed to start through nulladrift run, so a policy that requires the wrapper refuses it";

/**
 * The same policy, with every approved stdio server allowed only through the wrapper. A refused
 * server is refused both ways, so wrapping it does not get it past a denylist. A stdio server a
 * plugin brings is started as the plugin says, never through the wrapper, so it is left out; a
 * remote one keeps its URL, as a configured remote server does.
 */
export function wrapPolicyInput(input: PolicyInput, wrapper: Wrapper): PolicyInput {
  const unwrappable = input.allow.filter((entry) => entry.plugin !== undefined && entry.command !== undefined);
  return {
    ...input,
    allow: input.allow.filter((entry) => !unwrappable.includes(entry)).map((entry) => wrap(wrapper, entry)),
    deny: [...input.deny, ...input.deny.filter((entry) => entry.command !== undefined).map((entry) => wrap(wrapper, entry))],
    skipped: [...input.skipped, ...unwrappable.map((entry) => ({ subject: entry.name, kind: "plugin-server" as const, reason: PLUGIN_SERVER_UNWRAPPABLE }))].sort((a, b) =>
      a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0,
    ),
  };
}

const isTable = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `command` with the `--enforce` after the wrapper's `run` taken out, or nothing when it does not start the wrapper that way. */
function plainCommand(command: readonly unknown[], wrapper: Wrapper): unknown[] | undefined {
  const head = [...wrapper.command, "run", "--enforce"];
  if (command.length <= head.length || head.some((part, index) => command[index] !== part)) return undefined;
  return [...head.slice(0, -1), ...command.slice(head.length)];
}

/**
 * A deployed policy, parsed (JSON, or Codex's TOML), with every entry that starts the wrapper as
 * `run --enforce` read as the same entry without `--enforce`.
 *
 * For `policy check --wrap` without `--enforce`: such an entry allows exactly the server the plain
 * one does, through the same wrapper, and only adds the check, so a deployment that enforces some
 * servers or all of them matches. `policy check --wrap --enforce` compares without this, so an entry
 * that leaves `--enforce` out is reported.
 */
export function enforcedAsPlain(client: PolicyClient, deployed: unknown, wrapper: Wrapper): unknown {
  if (!isTable(deployed)) return deployed;
  if (client === "cursor") {
    const prefix = `${[...wrapper.command, "run", "--enforce"].join(" ")} `;
    const list = deployed["mcpAllowlist"];
    if (!Array.isArray(list)) return deployed;
    return {
      ...deployed,
      mcpAllowlist: list.map((entry) => (typeof entry === "string" && entry.startsWith(prefix) ? `${[...wrapper.command, "run"].join(" ")} ${entry.slice(prefix.length)}` : entry)),
    };
  }
  if (client === "codex") {
    const identity = (entry: unknown): unknown => {
      if (!isTable(entry) || !isTable(entry["identity"]) || !isTable(entry["identity"]["command"])) return entry;
      const command = entry["identity"]["command"];
      const args = command["args"];
      if (typeof command["executable"] !== "string" || !Array.isArray(args)) return entry;
      // Only exact rules name an argument; a rule of any other kind is left for the comparison to report.
      const exact = args.map((rule) => (isTable(rule) && rule["match"] === "exact" && Object.keys(rule).length === 2 ? rule["value"] : undefined));
      const plain = plainCommand([command["executable"], ...exact], wrapper);
      if (plain === undefined) return entry;
      // `--enforce` comes after the wrapper and `run`; `args` leave out the executable, the wrapper's first word.
      const at = wrapper.command.length;
      return { ...entry, identity: { ...entry["identity"], command: { ...command, args: [...args.slice(0, at), ...args.slice(at + 1)] } } };
    };
    const servers = deployed["mcp_servers"];
    return isTable(servers) ? { ...deployed, mcp_servers: Object.fromEntries(Object.entries(servers).map(([name, entry]) => [name, identity(entry)])) } : deployed;
  }
  const plain = (list: unknown) =>
    Array.isArray(list)
      ? list.map((matcher) => {
          if (!isTable(matcher) || !Array.isArray(matcher["serverCommand"])) return matcher;
          const command = plainCommand(matcher["serverCommand"], wrapper);
          return command === undefined ? matcher : { ...matcher, serverCommand: command };
        })
      : list;
  return {
    ...deployed,
    ...("allowedMcpServers" in deployed ? { allowedMcpServers: plain(deployed["allowedMcpServers"]) } : {}),
    ...("deniedMcpServers" in deployed ? { deniedMcpServers: plain(deployed["deniedMcpServers"]) } : {}),
  };
}
