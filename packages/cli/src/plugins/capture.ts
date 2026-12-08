/**
 * Every plugin the project's committed files bring in from outside the repository, pinned or
 * reported, whichever client's file names it.
 *
 * Three readers, one pipeline. Each reader knows which files its client reads and how they name a
 * plugin; from the source on, they share the fetches, the hashing, the steering scan and the shape
 * of a pin (`resolve.ts`):
 * - Claude Code and Copilot: `.claude/settings.json` and `.github/copilot/settings.json` (`settings.ts`);
 * - Devin: `requiredPlugins` and `optionalPlugins` in `.devin/config.json`, and what those plugins
 *   require in turn (`devin.ts`);
 * - Codex: the plugins `.codex/config.toml` enables, from the repository's marketplace or Codex's
 *   own (`codex.ts`).
 *
 * Their keys cannot collide: phase 1's are `plugin:<name>@<marketplace>` with no `:` after the
 * prefix, Devin's are `plugin:<name>@devin:<source>` and Codex's `plugin:<name>@codex:<marketplace>`.
 */
import type { SteeringSignal } from "@nulladrift/core";
import type { LockedPlugin } from "../lock/types";
import { setOwn } from "../lib/own";
import { captureCodex, CODEX_CONFIG_FILE, CODEX_MARKETPLACE_FILES } from "./codex";
import { captureDevin, DEVIN_CONFIG_FILE } from "./devin";
import { Fetches, localSourcesAllowed, PLUGIN_FETCH_TIMEOUT_MS, pinSettingsPlugins, type FetchOptions, type PluginDefinitionFiles, type PluginFailure, type ReaderResult } from "./resolve";
import { discoverPlugins, PLUGIN_SETTINGS_FILES, type PluginDiscovery } from "./settings";

export interface PluginCapture {
  subjects: Record<string, LockedPlugin>;
  failures: PluginFailure[];
  /** Steering signals in files that reach the model, by plugin key and then by path. */
  signals: Record<string, Record<string, SteeringSignal[]>>;
  /** What each pin does not cover, by plugin key. Reported, never failed. */
  gaps: Record<string, string[]>;
  /**
   * The settings files' marketplaces and plugins, with `problems` and `filesRead` covering every
   * reader: a Devin or Codex file that exists and could not be read is an unfinished audit too.
   */
  discovery: PluginDiscovery;
  /** Said beside the verdict and never part of it, such as a plugin listed with a source its client does not install. */
  notes: string[];
  /** For each pinned plugin, what the MCP servers it brings are read from (`plugins/servers.ts`). */
  definitions: Record<string, PluginDefinitionFiles>;
}

export interface PluginCaptureOptions {
  projectRoot: string;
  timeoutMs?: number;
  localSources?: boolean;
  env?: NodeJS.ProcessEnv;
}

/** Every file a reader looks at, for saying where `init` looked when it found nothing. */
export const PLUGIN_FILES: readonly string[] = [...PLUGIN_SETTINGS_FILES.map(({ file }) => file), DEVIN_CONFIG_FILE, CODEX_CONFIG_FILE, ...CODEX_MARKETPLACE_FILES];

function merge(into: PluginCapture, from: ReaderResult): void {
  for (const [key, entry] of Object.entries(from.subjects)) {
    if (Object.hasOwn(into.subjects, key)) {
      // Not reachable by construction (the key spaces are disjoint); refused rather than overwritten if it ever is.
      into.failures.push({ key, reason: "is named by two readers under one key, so neither pin is kept" });
      continue;
    }
    setOwn(into.subjects, key, entry);
  }
  for (const [key, value] of Object.entries(from.signals)) setOwn(into.signals, key, value);
  for (const [key, value] of Object.entries(from.definitions)) if (!Object.hasOwn(into.definitions, key)) setOwn(into.definitions, key, value);
  for (const [key, value] of Object.entries(from.gaps)) setOwn(into.gaps, key, value);
  into.failures.push(...from.failures);
  into.notes.push(...from.notes);
}

/** Every plugin the project's files enable from outside the repository, pinned or reported. */
export async function capturePlugins(options: PluginCaptureOptions): Promise<PluginCapture> {
  const settings = await discoverPlugins(options.projectRoot);
  const resolved: FetchOptions = {
    projectRoot: options.projectRoot,
    timeoutMs: options.timeoutMs ?? PLUGIN_FETCH_TIMEOUT_MS,
    localSources: options.localSources ?? localSourcesAllowed(options.env),
    env: options.env ?? process.env,
  };
  const fetches = new Fetches(resolved);
  const capture: PluginCapture = {
    subjects: {},
    failures: [],
    signals: {},
    gaps: {},
    discovery: { ...settings, problems: [...settings.problems], filesRead: [...settings.filesRead] },
    notes: [],
    definitions: {},
  };
  try {
    // One at a time, as phase 1 read them: a repository named twice is fetched once, and the order is the same on every run.
    merge(capture, await pinSettingsPlugins(settings, fetches, resolved));
    for (const reader of [captureDevin, captureCodex]) {
      const result = await reader(fetches, resolved);
      merge(capture, result);
      capture.discovery.problems.push(...result.problems);
      capture.discovery.filesRead.push(...result.filesRead);
    }
  } finally {
    await fetches.dispose();
  }
  return capture;
}
