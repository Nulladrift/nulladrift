/**
 * The Vercel AI SDK (`ai` with `@ai-sdk/mcp`): compare a server's tool definitions with
 * `mcp.lock` between listing them and turning them into tools.
 *
 *     import { createMCPClient } from "@ai-sdk/mcp";
 *     import { observeTools } from "@nulladrift/core/adapters/ai-sdk";
 *
 *     const lock = JSON.parse(readFileSync("mcp.lock", "utf8"));
 *     const client = await createMCPClient({ transport });
 *     const tools = client.toolsFromDefinitions(observeTools(lock, "memory", await client.listTools()));
 *
 * The AI SDK's own `fingerprintTools` and `detectToolDrift` compare a tool's description, input
 * schema and title against a baseline you store yourself. This compares every field `check` pins
 * (output schema, annotations, `_meta`, icons, execution as well), against the lock your
 * repository already reviewed, and says what changed in `check`'s words.
 *
 * Observe only: the definitions come back unchanged. A drift is reported by `onDrift` or, without
 * one, a `console.warn` line per change. One page of a paginated listing (a `nextCursor`) is not
 * read as the whole list, so a pinned tool missing from it is not reported removed.
 */
import type { Lockfile } from "../lock/types";
import { checkTools, describeToolCheck, hasToolDrift, printable, type ToolCheck, type ToolListing } from "../runtime/tools";

export interface ObserveToolsOptions {
  /** Told when the listing differs from the lock in any way. */
  onDrift?: (check: ToolCheck) => void;
}

/** Returns `definitions` as it was given, after comparing it with what `mcp.lock` pins for `server`. */
export function observeTools<T extends ToolListing>(lock: Lockfile, server: string, definitions: T, options: ObserveToolsOptions = {}): T {
  let check: ToolCheck;
  try {
    check = checkTools(lock, server, definitions);
  } catch (error) {
    // Observe only: a lock that cannot be read is said, and the agent keeps its tools.
    console.warn(`nulladrift: ${printable(server)}: the tools could not be compared with mcp.lock: ${printable(error instanceof Error ? error.message : String(error))}`);
    return definitions;
  }
  if (hasToolDrift(check)) {
    if (options.onDrift) options.onDrift(check);
    else for (const line of describeToolCheck(check)) console.warn(line);
  }
  return definitions;
}
