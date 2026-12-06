import { servedUndeclared, type UndeclaredList } from "@nulladrift/core";
import type { Lockfile } from "../lock/types";
import { mcpServers } from "../lock/types";

/** A server that serves lists it does not declare; see `servedUndeclared`. */
export interface UndeclaredServer {
  server: string;
  lists: UndeclaredList[];
}

/** Every such server in a lock, by name. */
export function undeclaredServers(lock: Lockfile): UndeclaredServer[] {
  return mcpServers(lock)
    .flatMap(([server, entry]) => {
      const lists = servedUndeclared(entry);
      return lists.length > 0 ? [{ server, lists }] : [];
    })
    .sort((a, b) => a.server.localeCompare(b.server));
}

/**
 * The same sentence in `init` and every `check` report. It does not decide the verdict: what the
 * server serves is pinned and compared like anything else, so a change to it fails as drift. It
 * says that a client following the specification is shown less than one that asks anyway, which
 * is worth knowing at the moment the surface is approved.
 */
export function undeclaredLine(entry: UndeclaredServer): string {
  const lists = entry.lists.join(" and ");
  return `serves ${lists} without declaring ${entry.lists.length === 1 ? "that capability" : "those capabilities"}, so a client that follows the specification never sees them and one that asks anyway does. Pinned and compared like the rest.`;
}
