/**
 * The OpenAI Agents SDK (`@openai/agents`): a `toolFilter` that compares each MCP tool with
 * `mcp.lock` as the agent receives it, and lets every tool through.
 *
 *     import { MCPServerStdio } from "@openai/agents";
 *     import { lockToolFilter } from "@nulladrift/core/adapters/openai-agents";
 *
 *     const lock = JSON.parse(readFileSync("mcp.lock", "utf8"));
 *     const memory = new MCPServerStdio({
 *       name: "memory",
 *       fullCommand: "npx -y @modelcontextprotocol/server-memory@2.2.2",
 *       toolFilter: lockToolFilter(lock),
 *     });
 *
 * The SDK calls the filter once per tool each time it lists the server's tools, so this sees the
 * listing the model is about to be given, including after the server changes it. It cannot see a
 * pinned tool that is no longer listed, because the filter is only called for tools that are, and
 * the SDK calls it only during a run (with an agent and a run context).
 *
 * Observe only: the filter always returns true. A changed or unpinned tool is reported once per
 * distinct definition, by `onDrift` or, without one, a `console.warn` line per change. Hiding the
 * tool is the caller's choice to make in `onDrift`'s place, not this module's.
 */
import type { ToolInput } from "../lock/members";
import type { Lockfile } from "../lock/types";
import { createHash } from "node:crypto";
import { checkTools, describeToolCheck, printable, type ToolCheck } from "../runtime/tools";

/** How many distinct definitions are remembered as reported; the oldest is forgotten past this. */
const REMEMBERED = 1_000;

/** The part of the Agents SDK's `MCPToolFilterContext` this reads. */
export interface ToolFilterContext {
  serverName: string;
}

export interface LockToolFilterOptions {
  /** The server's name in `mcp.lock`, when it differs from the name the agent gives it. */
  server?: string;
  /** Told about each tool that differs from the lock, once per distinct definition. */
  onDrift?: (check: ToolCheck, tool: ToolInput) => void;
}

function warn(check: ToolCheck): void {
  for (const line of describeToolCheck(check)) console.warn(line);
}

/** A tool filter for an MCP server in the Agents SDK. Assignable to its `MCPToolFilterCallable`. */
export function lockToolFilter(lock: Lockfile, options: LockToolFilterOptions = {}): (context: ToolFilterContext, tool: ToolInput) => Promise<boolean> {
  // Hashes, not definitions, and a bounded number: a server that rotates a large description on every listing cannot grow this.
  const reported = new Set<string>();
  return async (context, tool) => {
    const server = options.server ?? context.serverName;
    let check: ToolCheck;
    try {
      // One tool at a time is one page of the listing: its siblings are not missing, just not here.
      check = checkTools(lock, server, [tool], { complete: false });
    } catch (error) {
      console.warn(`nulladrift: ${printable(server)}: the tools could not be compared with mcp.lock: ${printable(error instanceof Error ? error.message : String(error))}`);
      return true;
    }
    if (check.pinned && check.approved.length > 0) return true;
    const key = createHash("sha256")
      .update(`${server}\u0000${JSON.stringify(check.changes.map((change) => change.after ?? change.summary))}\u0000${JSON.stringify(check.unreadable ?? [])}\u0000${tool.name}`)
      .digest("hex");
    if (!reported.has(key)) {
      reported.add(key);
      if (reported.size > REMEMBERED) reported.delete(reported.values().next().value!);
      (options.onDrift ?? warn)(check, tool);
    }
    return true;
  };
}
