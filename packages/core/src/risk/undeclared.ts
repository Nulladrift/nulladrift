/**
 * Lists a server serves without declaring the capability for them.
 *
 * A server MUST declare a capability it serves, and a client that follows the specification
 * never asks for a list the server did not declare. Several clients ask anyway, and get whatever
 * the server answers. The collector used to follow the specification, so a server that declared
 * only `logging` and answered `tools/list` had no tools pinned and could change them at will.
 * Found in a security review. They are pinned now; this says which servers do it, because a
 * server that hides what it offers from careful clients and shows it to careless ones is worth a
 * reviewer's attention whether or not anything has changed yet.
 *
 * Read off a lock entry rather than the wire, so the control plane can ask the same question of
 * the surface it was sent.
 */
export type UndeclaredList = "tools" | "resources" | "prompts";

export function servedUndeclared(entry: {
  capabilities?: Record<string, unknown>;
  tools?: readonly unknown[];
  resources?: readonly unknown[];
  resourceTemplates?: readonly unknown[];
  prompts?: readonly unknown[];
}): UndeclaredList[] {
  const declares = (capability: string): boolean => {
    const capabilities = entry.capabilities;
    if (capabilities === null || typeof capabilities !== "object" || !Object.hasOwn(capabilities, capability)) return false;
    const value = capabilities[capability];
    return value !== null && value !== undefined && value !== false;
  };
  const served = (members: readonly unknown[] | undefined): boolean => Array.isArray(members) && members.length > 0;
  const lists: UndeclaredList[] = [];
  if (served(entry.tools) && !declares("tools")) lists.push("tools");
  if ((served(entry.resources) || served(entry.resourceTemplates)) && !declares("resources")) lists.push("resources");
  if (served(entry.prompts) && !declares("prompts")) lists.push("prompts");
  return lists;
}
