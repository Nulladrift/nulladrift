/** Turning a captured surface into the entry that goes in `mcp.lock`. */
import { byName, lockPrompt, lockResource, lockResourceTemplate, lockTool } from "@nulladrift/core/lock/members";
import type { ConfiguredServer } from "../config/types";
import type { CapturedSurface } from "../mcp/types";
import { digest, toJson } from "./canonical";
import { redactArgs, redactCommand, redactCwd } from "./credentials";
import { sanitizeUrl } from "./normalize";
import { lockClient, type LockedMcpServer, type LockedTransport, type LockPolicy } from "./types";

// Moved to @nulladrift/core, so an agent checking its live tools builds the digests the lock holds.
export { lockIcons } from "@nulladrift/core/lock/members";

/**
 * What a server is reached by, written down without the credentials used to reach it.
 *
 * Environment values and header values were never stored, only their names, and a URL loses its
 * query and fragment. `args` were stored expanded, which undid all of that: a config keeps a
 * secret out of the repository by writing `--token=${API_KEY}`, and this wrote the expanded value
 * into `mcp.lock`, which is the file the README tells you to commit.
 *
 * So the configured form is what gets written down -- `${API_KEY}`, the thing the author chose to
 * put in version control -- while the expanded form is only ever used to start the process. A
 * config that changes which variable it reads is still drift, and is still visible.
 */
export function lockTransport(server: ConfiguredServer): LockedTransport {
  const { transport } = server;
  if (transport.type === "stdio") {
    // A credential written literally in the config is left out too, wherever it sits; see redactArgs.
    const command = redactCommand(transport.asWritten?.command ?? transport.command);
    const args = redactArgs(transport.asWritten?.args ?? transport.args);
    const cwd = transport.asWritten ? transport.asWritten.cwd : transport.cwd;
    return {
      type: "stdio",
      command,
      args: args.length > 0 ? args : undefined,
      envKeys: Object.keys(transport.env).length > 0 ? Object.keys(transport.env).sort() : undefined,
      cwd: cwd === undefined ? undefined : redactCwd(cwd),
    };
  }
  const headerKeys = Object.keys(transport.headers);
  return {
    type: transport.type,
    url: sanitizeUrl(transport.asWritten?.url ?? transport.url),
    headerKeys: headerKeys.length > 0 ? headerKeys.sort() : undefined,
  };
}

export function buildLockedServer(server: ConfiguredServer, surface: CapturedSurface, policy?: LockPolicy): LockedMcpServer {
  const ignoredMeta = policy?.ignoreMetaPrefixes ?? [];

  // Sorted once locked, so copies that share a name and a URI are ordered by what they lock: see byName.
  const tools = byName(surface.tools.map((tool) => lockTool(tool, ignoredMeta)));
  const resources = byName(surface.resources.map((resource) => lockResource(resource, ignoredMeta)));
  const resourceTemplates = byName(surface.resourceTemplates.map((template) => lockResourceTemplate(template, ignoredMeta)));
  const prompts = byName(surface.prompts.map((prompt) => lockPrompt(prompt, ignoredMeta)));

  const entry = {
    /*
     * Under a name every reader in use accepts: one 0.20.1 does not know is written as `generic`,
     * and `file` still says which client's config the server came from. See LOCK_CLIENTS. A server a
     * plugin brings keeps its client's own name, as a plugin does: only a reader of version 4 sees it.
     */
    source: { ...server.source, client: server.source.plugin !== undefined ? server.source.client : lockClient(server.source.client) },
    transport: lockTransport(server),
    protocol: surface.protocol,
    serverInfo: surface.serverInfo,
    capabilities: surface.capabilities,
    instructions: surface.instructions,
    tools: tools.length > 0 ? tools : undefined,
    resources: resources.length > 0 ? resources : undefined,
    resourceTemplates: resourceTemplates.length > 0 ? resourceTemplates : undefined,
    prompts: prompts.length > 0 ? prompts : undefined,
  };

  /*
   * The server digest deliberately leaves out `source`: moving a server between config files is
   * not a capability change, and breaking the digest for it would make a file reorganisation
   * look like a security event. Members contribute their digests rather than their full bodies,
   * so the cost of sealing a large server stays linear.
   */
  const covered = {
    transport: entry.transport,
    protocol: entry.protocol,
    serverInfo: entry.serverInfo,
    capabilities: entry.capabilities,
    instructions: entry.instructions,
    tools: tools.map((tool) => tool.digest),
    resources: resources.map((resource) => resource.digest),
    resourceTemplates: resourceTemplates.map((template) => template.digest),
    prompts: prompts.map((prompt) => prompt.digest),
  };

  // Outside the digest: how much was seen is not part of what was seen, nor which credential saw it.
  return {
    kind: "mcp-server",
    ...entry,
    ...(server.profile ? { credential: { server: server.profile.server, profile: server.profile.name } } : {}),
    ...(surface.coverage ? { coverage: surface.coverage } : {}),
    digest: digest(toJson(covered)),
  };
}
