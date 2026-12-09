/**
 * The tools of a plugin's own MCP servers, read by starting them in a sandbox (`sandbox.ts`), or
 * carried as `mcp.lock` holds them.
 *
 * - `init` and `review`, with a person there, start each server whose code is all in its plugin,
 *   from exactly the files about to be pinned, and pin what it lists as an `mcp-server` subject keyed
 *   `<plugin key> › <server>`, marked with the digest of the plugin's files it was measured from.
 * - While the plugin's files are still those, the pinned tools stand for them: `review` does not
 *   start the server again, and `check` compares nothing for it.
 * - Once they are not, the plugin's change is reported as it always was, and the pinned tools are
 *   held: carried as they are, so they are not reported as removed, and never compared. `review`
 *   measures the server again; if it cannot, and the new files are accepted, the old tools are
 *   dropped from the lock rather than kept beside files they were not measured from.
 *
 * Never part of the verdict: a server that is not measured (no Docker, an exit, a timeout, a command
 * no image has) is said beside it, as "pinned by its files" is, and the exit code is what it would
 * have been without a sandbox. `check` never starts plugin code, here or anywhere.
 */
import type { ConfiguredServer } from "../config/types";
import { buildLockedServer } from "../lock/build";
import { isMcpServer, PLUGIN_SERVER_SEPARATOR, type LockedMcpServer, type LockedPlugin, type Lockfile, type LockPolicy } from "../lock/types";
import { captureSurface } from "../mcp/capture";
import { DEFAULT_TIMEOUT_MS } from "../mcp/connect";
import { boundReason } from "../mcp/types";
import { own, setOwn } from "../lib/own";
import { isObject } from "./clients";
import type { PluginCodeSandbox } from "./code";
import type { PluginDefinitionFiles } from "./resolve";
import { DockerSandbox, pluginTar, sandboxLaunch, sandboxRefusal, type Sandbox, type SandboxImage, type SandboxLaunch } from "./sandbox";
import type { SandboxCandidate } from "./servers";

/**
 * Whether this run starts plugin code in a sandbox: a sandbox to start it in (`init` and `review`
 * with a person there), or why not. Absent for `check` and `push`, which never start it.
 */
export type SandboxSetting = { runner: Sandbox } | { off: string };

/**
 * The sandbox `init` and `review` start plugin code in: Docker, with a person at the terminal, `CI`
 * unset and no `--no-sandbox`; otherwise why not. Whether Docker is running is found out only when
 * there is a server to start.
 */
export function sandboxSetting(options: { noSandbox?: boolean; sandbox?: SandboxSetting }, env: NodeJS.ProcessEnv = process.env): SandboxSetting {
  if (options.sandbox !== undefined) return options.sandbox;
  const off = sandboxRefusal({ env, interactive: process.stdin.isTTY === true, wanted: options.noSandbox !== true });
  return off !== undefined ? { off } : { runner: new DockerSandbox({ env }) };
}

export interface MeasureOptions {
  sandbox?: SandboxSetting;
  /** The lock this run compares with or writes over: where measured tools are carried from. */
  previous?: Lockfile;
  policy?: LockPolicy;
  timeoutMs?: number;
}

export interface Measured {
  /** Measured on this run, or carried from the previous lock: what goes into the reading's subjects. */
  subjects: Record<string, LockedMcpServer>;
  /** By subject key: what happened to each server that runs its plugin's code. */
  states: Record<string, PluginCodeSandbox>;
}

/** A server pinned from a sandbox for this plugin, in the lock, or nothing. */
function measuredBefore(previous: Lockfile | undefined, candidate: SandboxCandidate): LockedMcpServer | undefined {
  const subject = own(previous?.subjects, candidate.key);
  return isMcpServer(subject) && subject.sandbox !== undefined && subject.source.plugin === candidate.plugin ? subject : undefined;
}

/** The definition as the plugin writes it, for the lock: names of its variables, never their values. */
function recorded(candidate: SandboxCandidate): ConfiguredServer {
  const value = isObject(candidate.definition) ? candidate.definition : {};
  const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : []);
  const env = isObject(value["env"]) ? Object.fromEntries(Object.keys(value["env"]).map((name) => [name, ""])) : {};
  return {
    name: candidate.key,
    source: { client: candidate.client, file: `${candidate.plugin}${PLUGIN_SERVER_SEPARATOR}${candidate.file}`, scope: "project", plugin: candidate.plugin },
    transport: {
      type: "stdio",
      command: typeof value["command"] === "string" ? value["command"] : "",
      args: strings(value["args"]),
      env,
      ...(typeof value["cwd"] === "string" ? { cwd: value["cwd"] } : {}),
    },
  };
}

function toolCount(subject: LockedMcpServer): number {
  return subject.tools?.length ?? 0;
}

/**
 * Measures, carries or holds the tools of every server in `candidates`, as the comment at the top
 * says. `plugins` are the pins this run made, and `definitions` what their files were read from.
 */
export async function measureInPlugin(
  candidates: readonly SandboxCandidate[],
  plugins: Readonly<Record<string, LockedPlugin>>,
  definitions: Readonly<Record<string, PluginDefinitionFiles>>,
  options: MeasureOptions,
): Promise<Measured> {
  const subjects: Record<string, LockedMcpServer> = {};
  const states: Record<string, PluginCodeSandbox> = {};
  const runner = options.sandbox !== undefined && "runner" in options.sandbox ? options.sandbox.runner : undefined;
  const off = options.sandbox !== undefined && "off" in options.sandbox ? options.sandbox.off : undefined;

  /** Not measured on this run: the old tools are held when there are any, and otherwise it is said why. */
  const notMeasured = (candidate: SandboxCandidate, reason: string): void => {
    const before = measuredBefore(options.previous, candidate);
    if (before !== undefined) {
      setOwn(subjects, candidate.key, before);
      setOwn(states, candidate.key, { state: "held", reason });
    } else if (options.sandbox !== undefined) {
      setOwn(states, candidate.key, { state: "not-measured", reason });
    }
  };

  const toMeasure: Array<{ candidate: SandboxCandidate; launch: SandboxLaunch; digest: string }> = [];
  for (const candidate of candidates) {
    const pin = own(plugins, candidate.plugin);
    const before = measuredBefore(options.previous, candidate);
    if (pin !== undefined && before !== undefined && before.sandbox!.files === pin.digest) {
      // Measured from these very files: what the lock holds stands for them.
      setOwn(subjects, candidate.key, before);
      setOwn(states, candidate.key, { state: "pinned", tools: toolCount(before) });
      continue;
    }
    if (runner === undefined) {
      notMeasured(candidate, off ?? "check never starts a plugin's code, and its plugin's files changed since its tools were measured; `nulladrift review` measures it again");
      continue;
    }
    if (pin === undefined) {
      notMeasured(candidate, "its plugin was not pinned on this run");
      continue;
    }
    const launch = sandboxLaunch(candidate.client, candidate.definition, runner.paths);
    if (!launch.ok) {
      notMeasured(candidate, launch.reason);
      continue;
    }
    toMeasure.push({ candidate, launch: launch.launch, digest: pin.digest });
  }
  if (runner === undefined) return { subjects, states };
  if (toMeasure.length === 0) {
    await runner.dispose().catch(() => {});
    return { subjects, states };
  }

  try {
    // Each plugin written once, from bytes held to its pin, before anything is started.
    const tars = new Map<string, { ok: true; tar: Buffer; image: SandboxImage } | { ok: false; reason: string }>();
    for (const { candidate, launch } of toMeasure) {
      if (tars.has(candidate.plugin)) continue;
      const entries = own(definitions, candidate.plugin)?.entries;
      const pin = own(plugins, candidate.plugin)!;
      if (entries === undefined) {
        tars.set(candidate.plugin, { ok: false, reason: "its plugin's files were not kept to write into the sandbox" });
        continue;
      }
      const built = await pluginTar(entries, pin.files);
      tars.set(candidate.plugin, built.ok ? { ok: true, tar: built.tar, image: launch.image } : { ok: false, reason: `nothing was started: ${built.reason}` });
    }
    const runnable = toMeasure.filter(({ candidate }) => tars.get(candidate.plugin)?.ok === true);
    for (const { candidate } of toMeasure) {
      const tar = tars.get(candidate.plugin);
      if (tar !== undefined && !tar.ok) notMeasured(candidate, tar.reason);
    }
    if (runnable.length === 0) return { subjects, states };

    const unready = await runner.ready([...new Set(runnable.map(({ launch }) => launch.image))]);
    if (unready !== undefined) {
      for (const { candidate } of runnable) notMeasured(candidate, unready);
      return { subjects, states };
    }

    const handles = new Map<string, { ok: true; handle: string } | { ok: false; reason: string }>();
    for (const { candidate, launch, digest } of runnable) {
      let handle = handles.get(candidate.plugin);
      if (handle === undefined) {
        const tar = tars.get(candidate.plugin) as { ok: true; tar: Buffer; image: SandboxImage };
        handle = await runner.materialize(tar.tar, tar.image);
        handles.set(candidate.plugin, handle);
      }
      if (!handle.ok) {
        notMeasured(candidate, handle.reason);
        continue;
      }
      const server = recorded(candidate);
      try {
        const surface = await captureSurface({ ...server, transport: runner.transport(handle.handle, launch) }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        // A listing read in part is not pinned: pinned, it would be an unfinished audit, and a measurement never is one.
        if (surface.coverage !== undefined) {
          notMeasured(candidate, `its tools could not be read in full in the sandbox: ${boundReason(surface.coverage.reasons.join("; "))}`);
          continue;
        }
        const entry: LockedMcpServer = { ...buildLockedServer(server, surface, options.policy), sandbox: { files: digest } };
        setOwn(subjects, candidate.key, entry);
        setOwn(states, candidate.key, { state: "measured", tools: toolCount(entry) });
      } catch (error) {
        notMeasured(candidate, `it did not list its tools in the sandbox: ${boundReason((error as Error).message)}`);
      }
    }
    return { subjects, states };
  } finally {
    await runner.dispose().catch(() => {});
  }
}
