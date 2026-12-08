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
 */
import { REDACTED } from "../lock/credentials";
import type { PolicyEntry, PolicyInput } from "./model";

export interface Wrapper {
  /** How the wrapper starts on every machine the policy reaches: `["npx", "-y", "nulladrift@0.17.0"]`. */
  command: readonly string[];
  /** The lock the wrapper reads, at the same absolute path on every machine. */
  lock: string;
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
  return [...wrapper.command, "run", "--server", name, "--lock", wrapper.lock, "--", ...command];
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
