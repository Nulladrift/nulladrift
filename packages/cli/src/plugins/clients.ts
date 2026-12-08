/**
 * The few values every plugin module shares, kept apart so that reading a plugin's server
 * definitions (`servers.ts`) needs nothing from fetching it (`resolve.ts`). `resolve.ts` reads the
 * definitions when it seals a pin, to find the code a plugin's own server runs (`code.ts`), and
 * re-exports these, so nothing that imported them from there changes.
 */

/**
 * Lets git read `file://` repositories and downloads go to `http://127.0.0.1`. For tests, which
 * must not reach the network, and nothing else: a lock that names a path on one machine is not a
 * lock anybody else can check. Set by the test suite, or by `NULLADRIFT_TEST_LOCAL_SOURCES=1`.
 */
export function localSourcesAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["NULLADRIFT_TEST_LOCAL_SOURCES"] === "1";
}

/** The clients whose reading of a plugin's MCP server definitions is pinned, in the order a key names the first of them. */
export const PLUGIN_CLIENTS = ["claude-code", "copilot", "codex", "devin"] as const;
export type PluginClient = (typeof PLUGIN_CLIENTS)[number];

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
