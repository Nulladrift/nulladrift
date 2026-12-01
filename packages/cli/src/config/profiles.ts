/**
 * Credential profiles: a configured server read again with another credential.
 *
 * Since the 2026-07-28 spec a server may list different tools to different credentials, and some
 * do: GitHub's MCP server lists 25 tools to a classic token with no scopes and 46 to one with
 * `repo` and `read:org`. A lock pinned with one credential says nothing about what the other
 * sees, and CI's token is rarely a developer's. `policy.credentials` names the others:
 *
 *     "credentials": { "github": { "repo": { "GITHUB_TOKEN": "GH_TOKEN_REPO" } } }
 *
 * reads `github` a second time with every `${GITHUB_TOKEN}` in its config filled from
 * `GH_TOKEN_REPO`, and pins that reading as `github#repo`. The config is filled again from the
 * entry its file writes, through the parser's own checks, so a profile is refused for exactly what
 * the configured server would be (a run credential, an unresolved placeholder, a secret without an
 * issuer). The lock holds variable names, never a value.
 */
import { profileKey, type LockedTransport, type LockPolicy } from "@nulladrift/core";
import { lockTransport } from "../lock/build";
import { anchorCwd } from "./discover";
import { isRunCredential } from "./expand";
import { transportFor, UnsupportedServerError, writtenOf } from "./parsers";
import type { ConfiguredServer } from "./types";

/** A profile that cannot be read: reported like an unreachable server, so the audit is incomplete. */
export interface ProfileProblem {
  /** The profile's subject key, `server#profile`. */
  server: string;
  reason: string;
  /** How the configured server is reached, for an agreement to leave the profile unaudited. */
  transport?: LockedTransport;
}

export function profileServers(
  servers: readonly ConfiguredServer[],
  credentials: LockPolicy["credentials"],
  env: Record<string, string | undefined>,
  projectRoot: string,
  /** Every name a config defines, including those skipped or defined two ways, which `servers` leaves out. */
  taken: ReadonlySet<string> = new Set(),
): { servers: ConfiguredServer[]; problems: ProfileProblem[] } {
  const derived: ConfiguredServer[] = [];
  const problems: ProfileProblem[] = [];
  if (!credentials) return { servers: derived, problems };
  const configured = new Map(servers.map((server) => [server.name, server]));

  for (const [serverName, profiles] of Object.entries(credentials)) {
    const base = configured.get(serverName);
    for (const [profile, mapping] of Object.entries(profiles)) {
      const name = profileKey(serverName, profile);
      const fail = (reason: string) => problems.push({ server: name, reason, ...(base ? { transport: lockTransport(base) } : {}) });
      if (!base) {
        fail(`policy.credentials names "${serverName}", and no config defines a server by that name`);
        continue;
      }
      /*
       * Any server of that name, not only one that parsed: one skipped or defined two ways was
       * missed, and the profile's record (the base server's transport) then stood for it, so a new
       * definition under the profile's name compared equal to the pin. No transport is recorded
       * for the collision, so the definition is what `check` compares with the pin.
       */
      if (configured.has(name) || taken.has(name)) {
        problems.push({ server: name, reason: `a config already defines a server named "${name}", which is this profile's name` });
        continue;
      }
      const written = writtenOf(base);
      if (!written) {
        fail("its definition could not be read again with other credentials");
        continue;
      }
      const refused = Object.values(mapping).filter((from) => isRunCredential(from));
      if (refused.length > 0) {
        fail(`${refused.join(", ")} is this run's own credential, which is never handed to a server`);
        continue;
      }
      const unset = Object.values(mapping).filter((from) => !env[from]);
      if (unset.length > 0) {
        fail(`${unset.join(", ")} ${unset.length === 1 ? "is" : "are"} not set, so the "${profile}" credential cannot be read`);
        continue;
      }

      const filled: Record<string, string | undefined> = { ...env };
      for (const [variable, from] of Object.entries(mapping)) filled[variable] = env[from];
      let transport;
      try {
        transport = transportFor(serverName, written.entry, { ...written.context, env: filled });
      } catch (error) {
        if (!(error instanceof UnsupportedServerError)) throw error;
        fail(error.message);
        continue;
      }
      // A variable the config never uses changes nothing, and the profile would pin the same credential's view again.
      const used = new Set((transport.filled ?? []).map((entry) => entry.name));
      const unused = Object.keys(mapping).filter((variable) => !used.has(variable));
      if (unused.length > 0) {
        fail(`its config does not use ${unused.map((variable) => `\${${variable}}`).join(", ")}, so the profile would read the same credential as the server`);
        continue;
      }
      // Values its env file supplied, which the entry alone does not hold.
      if (transport.type === "stdio" && base.transport.type === "stdio" && base.transport.envFile) {
        for (const key of base.transport.envFile.keys) {
          if (!Object.hasOwn(transport.env, key) && base.transport.env[key] !== undefined) transport.env[key] = base.transport.env[key]!;
        }
        transport.envFile = base.transport.envFile;
      }
      derived.push(anchorCwd({ name, source: base.source, transport, profile: { server: serverName, name: profile } }, projectRoot));
    }
  }
  return { servers: derived, problems };
}
