/**
 * Words for what a report is about, now that a lock holds plugins beside servers. A plugin's key
 * starts with `plugin:` and no server may be named that way, so the key says which it is. A server
 * a plugin brings is keyed under its plugin, `plugin:linear@codex:openai-curated › linear`: it is a
 * server, reported as one, and its key says which plugin it came with.
 */
import { isPluginServerKey, PLUGIN_KEY_PREFIX } from "../lock/types";
import type { AuditReport } from "./types";

/** A plugin's own key, not the key of a server it brings. */
export function isPluginName(name: string): boolean {
  return name.startsWith(PLUGIN_KEY_PREFIX) && !isPluginServerKey(name);
}

/** The key of a server a plugin brings. */
export function isPluginServerName(name: string): boolean {
  return isPluginServerKey(name);
}

/** `3 server(s)`, `3 server(s) and 1 plugin(s)`: what a clean run matched. */
export function checkedLine(report: Pick<AuditReport, "serversChecked" | "pluginsChecked">): string {
  const plugins = report.pluginsChecked ?? 0;
  return plugins > 0 ? `${report.serversChecked} server(s) and ${plugins} plugin(s)` : `${report.serversChecked} server(s)`;
}
