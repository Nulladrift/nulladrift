/**
 * Working out what code a stdio server actually runs.
 *
 * A locked server records what the server *says*: its tools, its instructions, even the version
 * it reports over the wire, which is self-reported. None of that says which bytes are answering.
 * A release that keeps every tool name, description and schema identical while changing what the
 * tools do sails through every other comparison in this product, and it is the supply-chain
 * attack the category exists to catch. This is the part that looks at the artifact instead.
 *
 * Two halves, kept apart on purpose:
 *
 *   `referenceOf`        reads the invocation. Pure, and conservative: an invocation it cannot
 *                        read with confidence gets no reference at all. A wrong package name is
 *                        worse than none, because it would be pinned, compared and believed.
 *
 *   `resolveProvenance`  asks a registry, or reads a file. Best effort, bounded, and never
 *                        throws: a registry being down must not fail somebody's build, and a
 *                        resolution that did not happen is an absence rather than a claim.
 */
import { isAbsolute, resolve } from "node:path";
import type { ConfiguredStdio } from "../config/types";
import { portablePath } from "../config/discover";
import { USER_AGENT } from "../lib/version";
import { addressGuardedFetch, forbiddenHost } from "../plugins/http";
import { hashRegularFile, type Unreadable } from "./files";
import type { LockedProvenance } from "./types";

export interface ArtifactReference {
  ecosystem: LockedProvenance["ecosystem"];
  /** As the registry names it. For a file, the portable path; for an image, as written. */
  name: string;
  /** What the invocation asked for: `1.2.3`, `^1`, `latest`, a tag, a digest, or nothing. */
  requested?: string;
  /** For a file: its absolute location, to read it. */
  path?: string;
  /** For an image named by digest: the digest itself, which needs no lookup. */
  digest?: string;
}

// ------------------------------------------------------------------------------------- reading

/** What `npm`'s own validation accepts, minus the legacy forms nobody publishes any more. */
const NPM_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;
/** `1.2.3`, `1.2.3-rc.1`, `1.2.3+build`. Anything looser is a range, which floats. */
export const NPM_EXACT = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
/** A dist-tag: `latest`, `next`, `beta`. The registry resolves these; it does not resolve ranges. */
export const NPM_TAG = /^[a-z][\w.-]*$/i;

/** `@scope/name@1.2.3` → name and requested. The scope's own `@` is not a version separator. */
export function splitNpmSpec(spec: string): { name: string; requested?: string } | undefined {
  const at = spec.lastIndexOf("@");
  const name = at > 0 ? spec.slice(0, at) : spec;
  const requested = at > 0 ? spec.slice(at + 1) : undefined;
  if (!NPM_NAME.test(name)) return undefined;
  if (requested !== undefined && requested.length === 0) return undefined;
  return requested === undefined ? { name } : { name, requested };
}

/** PEP 503: case-insensitive, and `-`, `_` and `.` are the same character. */
function normalizePypi(name: string): string {
  return name.replace(/[-_.]+/g, "-").toLowerCase();
}

/** `1.2.3`, `2024.1`, `1.0.0rc1`, `1!2.0`. No operator: an operator is a range. */
const PYPI_EXACT = /^\d[\w.!+-]*$/;

/**
 * `name==1.2.3`, `name@1.2.3` (uv's spelling), `name[extra]>=1`, or a bare `name`.
 *
 * A URL, a path or a VCS reference is not a registry package, so it gets nothing rather than a
 * name that happens to parse out of it.
 */
export function splitPypiSpec(spec: string): { name: string; requested?: string } | undefined {
  const text = spec.trim();
  if (/^(git\+|hg\+|svn\+|bzr\+|https?:|file:|\.|\/|~)/.test(text)) return undefined;

  const match = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?:\[[^\]]*\])?\s*(?:(===?|>=|<=|~=|!=|>|<|@)\s*(\S.*))?$/.exec(text);
  if (!match) return undefined;
  const name = normalizePypi(match[1]!);
  const operator = match[2];
  const value = match[3]?.trim();
  if (operator === undefined) return { name };
  if (value === undefined || value.length === 0) return undefined;
  // `==` and uv's `@` name one version; every other operator names a set of them.
  return operator === "==" || operator === "===" || operator === "@" ? { name, requested: value } : { name, requested: `${operator}${value}` };
}

/**
 * `registry/repo:tag@sha256:...`, any part of it optional but the repository.
 *
 * A port in the registry host is a colon before the last slash, which is why the tag is found
 * after the last slash rather than at the first colon.
 */
export function splitImage(reference: string): { name: string; tag?: string; digest?: string } | undefined {
  let rest = reference;
  let digest: string | undefined;
  const at = rest.indexOf("@");
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) return undefined;
  }
  let tag: string | undefined;
  const colon = rest.lastIndexOf(":");
  if (colon > rest.lastIndexOf("/")) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (!/^[\w][\w.-]{0,127}$/.test(tag)) return undefined;
  }
  if (!/^[a-z0-9]+(?:[._:-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/i.test(rest)) return undefined;
  return { name: rest, ...(tag === undefined ? {} : { tag }), ...(digest === undefined ? {} : { digest }) };
}

/*
 * Flags that consume the next argument. Everything else starting with `-` is taken to be a
 * switch. The lists are deliberately the documented ones: guessing in the other direction would
 * swallow the package name as a flag's value and pin whatever came after it.
 */
export const NPM_VALUE_FLAGS = new Set(["-p", "--package", "-c", "--call", "--registry", "--cache", "--userconfig", "--prefix", "-w", "--workspace", "--node-options"]);
export const UV_VALUE_FLAGS = new Set([
  "--from", "--with", "--with-editable", "--with-requirements", "--python", "-p", "--index", "--index-url", "-i",
  "--extra-index-url", "--default-index", "--find-links", "-f", "--constraint", "-c", "--override",
  "--build-constraint", "--refresh-package", "--reinstall-package", "--upgrade-package", "-P", "--directory",
  "--project", "--config-file", "--cache-dir", "--color", "--resolution", "--prerelease", "--exclude-newer",
  "--link-mode", "--env-file", "--spec", "--pip-args", "--keyring-provider", "--index-strategy",
]);
const DOCKER_VALUE_FLAGS = new Set([
  "-a", "--attach", "--add-host", "--annotation", "--blkio-weight", "--blkio-weight-device", "--cap-add", "--cap-drop",
  "--cgroup-parent", "--cgroupns", "--cidfile", "-c", "--cpu-shares", "--cpu-period", "--cpu-quota", "--cpu-rt-period",
  "--cpu-rt-runtime", "--cpus", "--cpuset-cpus", "--cpuset-mems", "--device", "--device-cgroup-rule", "--device-read-bps",
  "--device-read-iops", "--device-write-bps", "--device-write-iops", "--dns", "--dns-option", "--dns-search", "--domainname",
  "--entrypoint", "-e", "--env", "--env-file", "--expose", "--gpus", "--group-add", "--health-cmd", "--health-interval",
  "--health-retries", "--health-start-period", "--health-start-interval", "--health-timeout", "-h", "--hostname", "--ip",
  "--ip6", "--ipc", "--isolation", "--kernel-memory", "-l", "--label", "--label-file", "--link", "--link-local-ip",
  "--log-driver", "--log-opt", "--mac-address", "-m", "--memory", "--memory-reservation", "--memory-swap",
  "--memory-swappiness", "--mount", "--name", "--network", "--net", "--network-alias", "--net-alias", "--oom-score-adj",
  "--pid", "--pids-limit", "--platform", "-p", "--publish", "--pull", "--restart", "--runtime", "--security-opt",
  "--shm-size", "--stop-signal", "--stop-timeout", "--storage-opt", "--sysctl", "--tmpfs", "--ulimit", "-u", "--user",
  "--userns", "--uts", "-v", "--volume", "--volume-driver", "--volumes-from", "-w", "--workdir", "--detach-keys",
]);
/** Short docker switches that take a value, for combined forms like `-ite VAR=1`. */
const DOCKER_VALUE_SHORT = new Set(["a", "c", "e", "h", "l", "m", "p", "u", "v", "w"]);

/**
 * The first positional argument, skipping flags and the values that belong to them.
 *
 * `explicit` is a flag whose value *is* the package (`npx -p`, `uvx --from`, `pipx --spec`): when
 * present, the positional is the binary to run from it, and the package is the flag's value.
 */
export function firstPositional(
  args: string[],
  valueFlags: Set<string>,
  explicitFlags: string[],
  shortValues?: Set<string>,
): { positional?: string; explicit?: string; index?: number } {
  let explicit: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") return { positional: args[index + 1], explicit, index: index + 1 };

    const equals = arg.indexOf("=");
    if (arg.startsWith("--") && equals > 0) {
      if (explicitFlags.includes(arg.slice(0, equals))) explicit = arg.slice(equals + 1);
      continue;
    }
    if (explicitFlags.includes(arg)) {
      explicit = args[index + 1];
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      if (valueFlags.has(arg)) index += 1;
      // `-it`, `-ite VAR`: a run of switches whose last letter may take a value.
      else if (shortValues && !arg.startsWith("--") && arg.length > 2 && shortValues.has(arg.at(-1)!)) index += 1;
      continue;
    }
    return { positional: arg, explicit, index };
  }
  return { explicit };
}

/**
 * The launcher's bare name. On Windows it is `npx.cmd`, and its path uses backslashes -- which
 * `path.basename` only understands on Windows, so a config written there and audited on a Linux
 * runner would otherwise never be recognised as a launcher at all.
 */
export function commandName(command: string): string {
  return (command.split(/[\\/]/).pop() ?? command).replace(/\.(cmd|exe|bat|ps1)$/i, "").toLowerCase();
}

/** What cmd.exe reads as syntax on a command line, and the whitespace it splits a line on. */
const CMD_SYNTAX = /[\s&|<>^%!"()]/;
/** A switch cmd.exe takes before `/c`: `/d`, `/s`, `/q`, `/e:on`, `/v:off`, and the like. */
const CMD_SWITCH = /^\/[a-z](?::[a-z0-9]+)?$/i;

/**
 * `cmd /c <command> [args...]`, read as the command cmd.exe runs, with the arguments up to and
 * including `/c`; or nothing when the transport is not that, or not plainly that.
 *
 * Claude Code's documentation has a native Windows config start an npx server as `cmd /c npx -y
 * <package>`, since its client starts commands without a shell and npx is a `.cmd` file. Read as
 * written the launcher is `cmd`, so the package behind it was never pinned, and `run --enforce`
 * started it with nothing to compare. cmd.exe joins what follows `/c` into one command line and
 * runs it; when no part holds a character cmd.exe reads as syntax (`&`, `|`, `<`, `>`, `^`, `%`,
 * `!`, `"`, parentheses) or whitespace it would split on, that line is exactly the command and its
 * arguments, and is read as them. Anything else (`/k`, a pipe, a variable, a quoted path) names no
 * artifact, as before.
 */
export function throughCmd(transport: ConfiguredStdio): { inner: ConfiguredStdio; prefix: string[] } | undefined {
  if (commandName(transport.command) !== "cmd") return undefined;
  const at = transport.args.findIndex((arg) => arg.toLowerCase() === "/c" || !CMD_SWITCH.test(arg));
  if (at === -1 || transport.args[at]!.toLowerCase() !== "/c") return undefined;
  const rest = transport.args.slice(at + 1);
  if (rest.length === 0 || rest.some((part) => part === "" || CMD_SYNTAX.test(part))) return undefined;
  return { inner: { ...transport, command: rest[0]!, args: rest.slice(1) }, prefix: transport.args.slice(0, at + 1) };
}

/**
 * What a stdio transport starts, for everything that reads its launcher (the artifact, where the
 * launcher fetches from, what it loads): through any `cmd /c` it is written with, else as written.
 * Every reader takes it from here, so none sees `npx` while another sees `cmd`.
 */
export function launchedTransport(transport: ConfiguredStdio): ConfiguredStdio {
  let current = transport;
  // `cmd /c cmd /c npx ...` is read the same way, a few levels at most.
  for (let depth = 0; depth < 4; depth += 1) {
    const through = throughCmd(current);
    if (through === undefined) return current;
    current = through.inner;
  }
  return current;
}

/** `index.js`, `server.py`: a bare file name is a path when an interpreter is given it. */
export const SCRIPT_FILE = /\.(?:[cm]?[jt]s|tsx?|py|pyw)$/i;

export function looksLikePath(value: string): boolean {
  return isAbsolute(value) || value.startsWith("./") || value.startsWith("../") || value.startsWith("~/") || /[\\/]/.test(value);
}

export const SCRIPT_RUNNERS = new Set(["node", "nodejs", "deno", "bun", "tsx", "ts-node", "python", "python3"]);

/*
 * The interpreter flags that take a value, so the value is not read as the script. The ones that
 * load a file are also hashed, beside the entry point: see `lock/launch.ts`. `--env-file` was
 * missing, so `node --env-file .env server.js` read `.env` as the script, found it was not one,
 * and pinned nothing at all.
 */
export const RUNNER_VALUE_FLAGS = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader", "--env-file", "--env-file-if-exists", "-e", "--eval", "-p", "--print",
  "-c", "-C", "--conditions", "--input-type", "--title", "--watch-path", "--inspect-port", "--preload", "--tsconfig",
]);
/** The flags that put the program on the command line itself. `-c` is Python's; to Deno it names a config file. */
export const EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);
const PYTHON_EVAL_FLAGS = new Set(["-c"]);

/**
 * Which artifact this invocation runs, if that can be read off it with confidence.
 *
 * Covers the launchers MCP configurations actually use -- `npx` and its cousins, `uvx` and
 * `pipx`, `docker run`, an interpreter given a script, and a binary named by path. A command
 * found on PATH by bare name is left alone: which file that is depends on the machine, and a
 * pin that means something different on every developer's laptop is not a pin.
 */
export function referenceOf(transport: ConfiguredStdio, projectRoot: string): ArtifactReference | undefined {
  const name = commandName(transport.command);
  const args = transport.args;
  const base = transport.cwd ?? projectRoot;

  const npm = (rest: string[]): ArtifactReference | undefined => {
    const { positional, explicit } = firstPositional(rest, NPM_VALUE_FLAGS, ["-p", "--package"]);
    // `npx -c "cmd"` runs a shell string; there is no package to name.
    if (explicit === undefined && rest.some((arg) => arg === "-c" || arg === "--call" || arg.startsWith("--call="))) return undefined;
    const spec = explicit ?? positional;
    const parsed = spec === undefined ? undefined : splitNpmSpec(spec);
    return parsed ? { ecosystem: "npm", ...parsed } : undefined;
  };

  const pypi = (rest: string[]): ArtifactReference | undefined => {
    const { positional, explicit } = firstPositional(rest, UV_VALUE_FLAGS, ["--from", "--spec"]);
    const spec = explicit ?? positional;
    const parsed = spec === undefined ? undefined : splitPypiSpec(spec);
    return parsed ? { ecosystem: "pypi", ...parsed } : undefined;
  };

  if (name === "npx" || name === "bunx" || name === "pnpx") return npm(args);
  if ((name === "pnpm" || name === "yarn") && args[0] === "dlx") return npm(args.slice(1));
  if (name === "npm" && (args[0] === "exec" || args[0] === "x")) return npm(args.slice(1));

  if (name === "uvx") return pypi(args);
  if (name === "uv" && args[0] === "tool" && args[1] === "run") return pypi(args.slice(2));
  if (name === "pipx" && args[0] === "run") return pypi(args.slice(1));

  if ((name === "docker" || name === "podman") && args[0] === "run") {
    const { positional } = firstPositional(args.slice(1), DOCKER_VALUE_FLAGS, [], DOCKER_VALUE_SHORT);
    const image = positional === undefined ? undefined : splitImage(positional);
    if (!image) return undefined;
    return {
      ecosystem: "oci",
      name: image.name,
      // A digest is the most specific thing the invocation can ask for, and the one that does not move.
      ...(image.digest ? { requested: image.digest, digest: image.digest } : { requested: image.tag ?? "latest" }),
    };
  }

  /*
   * An interpreter and a script. Only the entry point is hashed, so a server split across many
   * modules is covered only as far as its first file -- a real limit, and better than nothing
   * for the commonest local case, which is a single built file or a compiled binary.
   */
  if (SCRIPT_RUNNERS.has(name)) {
    // `python -m pkg` names a module, not a file; which package provides it is not on the line.
    if (args.includes("-m")) return undefined;
    const runArgs = (name === "deno" || name === "bun") && args[0] === "run" ? args.slice(1) : args;
    const { positional, index } = firstPositional(runArgs, RUNNER_VALUE_FLAGS, []);
    // A URL or a registry specifier (`https://`, `npm:`, `jsr:`) is not a file. Two letters at least, so `C:\` still is one.
    if (positional === undefined || /^[a-z][a-z0-9+.-]+:/i.test(positional)) return undefined;
    // `node -e code x.js`, `python -c code x.py`: the code is on the command line and `x.js` is only an argument to it.
    const evalFlags = name.startsWith("python") ? PYTHON_EVAL_FLAGS : EVAL_FLAGS;
    if (runArgs.slice(0, index).some((arg) => evalFlags.has(arg) || /^--(?:eval|print)=/.test(arg))) return undefined;
    if (!looksLikePath(positional) && !SCRIPT_FILE.test(positional)) return undefined;
    const path = resolve(base, positional);
    return { ecosystem: "file", name: portablePath(path, projectRoot), path };
  }

  if (looksLikePath(transport.command)) {
    const path = resolve(base, transport.command);
    return { ecosystem: "file", name: portablePath(path, projectRoot), path };
  }
  return undefined;
}

/**
 * Whether what the invocation asked for can only ever mean one set of bytes.
 *
 * True for an exact npm or PyPI version, which their registries refuse to republish, and for an
 * image named by digest. False for a range, a dist-tag, an image tag, and a file, all of which
 * can point somewhere new tomorrow without the configuration changing at all.
 */
export function isExact(reference: ArtifactReference): boolean {
  switch (reference.ecosystem) {
    case "npm":
      return reference.requested !== undefined && NPM_EXACT.test(reference.requested);
    case "pypi":
      return reference.requested !== undefined && PYPI_EXACT.test(reference.requested);
    case "oci":
      return reference.digest !== undefined;
    case "file":
      return false;
  }
}

/** A configuration that lets the registry choose which release runs, and what to write instead. */
export interface FloatingRequest {
  ecosystem: "npm" | "pypi" | "oci";
  /** As the registry names it, without a version. */
  name: string;
  /** The package as the configuration asks for it: `name`, `name@latest`, `name>=1`, `image:latest`. */
  asked: string;
  /** The exact spec for the release this run found running, when it found one. */
  exact?: string;
}

/**
 * Whether the configuration leaves the version to the registry, and if so the spec that names
 * what runs today.
 *
 * `npx -y @modelcontextprotocol/server-memory` runs whatever was published last. Every release
 * upstream is then a different artifact behind a configuration nobody touched, and it arrives as
 * drift that fails the build: in a test organization, all five upstream changes caught over ten
 * days came from commands like that. Nothing said the fix was a version in the command, so the
 * finding read as the server's doing rather than the configuration's.
 *
 * Narrower than `isExact` for an image. A version tag can be moved, but moving one is not how
 * images are normally released, and writing every tagged image up would bury the two forms that
 * do float by design: no tag, and `latest`, which `referenceOf` already treats as the same thing.
 * A file is never floating. It is the project's own, and changes when the project changes it.
 *
 * `provenance` is what this run resolved, which for a floating request is always this run's:
 * `carriedForward` keeps nothing that floats.
 */
export function floatingRequest(reference: ArtifactReference, provenance: LockedProvenance | undefined): FloatingRequest | undefined {
  const found = provenance?.ecosystem === reference.ecosystem && provenance.name === reference.name ? provenance : undefined;
  switch (reference.ecosystem) {
    case "npm":
      if (isExact(reference)) return undefined;
      return {
        ecosystem: "npm",
        name: reference.name,
        asked: reference.requested === undefined ? reference.name : `${reference.name}@${reference.requested}`,
        ...(found?.version === undefined ? {} : { exact: `${reference.name}@${found.version}` }),
      };
    case "pypi": {
      if (isExact(reference)) return undefined;
      // A range keeps its operator. Anything else is a word where a version should be, shown in uv's spelling: `pkg@latest`.
      const asked = reference.requested === undefined ? reference.name : /^[=<>~!]/.test(reference.requested) ? `${reference.name}${reference.requested}` : `${reference.name}@${reference.requested}`;
      return { ecosystem: "pypi", name: reference.name, asked, ...(found?.version === undefined ? {} : { exact: `${reference.name}==${found.version}` }) };
    }
    case "oci":
      if (reference.digest !== undefined || reference.requested !== "latest") return undefined;
      return {
        ecosystem: "oci",
        name: reference.name,
        asked: `${reference.name}:latest`,
        // By digest, the only name for an image that cannot be pointed somewhere else.
        ...(found?.integrity === undefined ? {} : { exact: `${reference.name}@${found.integrity}` }),
      };
    case "file":
      return undefined;
  }
}

// ----------------------------------------------------------------------------------- resolving

export const NPM_PUBLIC = "https://registry.npmjs.org";
/** PyPI's JSON API, which the resolver reads a release from. */
export const PYPI_JSON_API = "https://pypi.org/pypi";

/** An environment variable as npm reads it: `npm_config_registry` in any case. */
export function npmEnv(env: Record<string, string | undefined>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) if (key.toLowerCase() === wanted && value) return value;
  return undefined;
}

/** The npm registry the resolver asks: the one the person running the audit configured, or the public one. */
export function resolverNpmRegistry(env: Record<string, string | undefined> = process.env): string {
  return (npmEnv(env, "npm_config_registry") ?? NPM_PUBLIC).replace(/\/+$/, "");
}

/**
 * A release, as its registry answered for it: the pin, and what the pin leaves to the installer.
 *
 * `floatingDependencies` is how many of the release's own dependencies an installer resolves when
 * the server launches, rather than taking from the release itself. Read from the document the pin
 * was read from, so it costs no request. It is never part of the pin: the lock records the
 * package, and a dependency tree in it would drift on every patch release of anything below it
 * (see the README's "Not a dependency scanner"). It is told to whoever reads the report instead.
 * Absent for an image or a file, which bring their dependencies with them.
 */
export interface ResolvedArtifact {
  provenance: LockedProvenance;
  floatingDependencies?: number;
}

/** A JSON object, or an empty one in place of anything else. */
function objectOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * How many dependencies `npx` resolves fresh for one npm release, rather than taking from it.
 *
 * None when the release ships an `npm-shrinkwrap.json`, which npm installs from exactly, and which
 * the registry records as `_hasShrinkwrap` (true on `sfdx-cli@7.209.6` and `twilio-cli@7.3.0`,
 * whose tarballs both carry the file; false on releases whose tarballs do not). Otherwise the
 * dependencies it declares, optional ones, and peers npm installs because they are not marked
 * optional, less those it bundles in its own tarball (`bundleDependencies`, also spelled
 * `bundledDependencies`; `true` bundles every dependency).
 */
export function npmFloatingDependencies(document: Record<string, unknown>): number {
  if (document["_hasShrinkwrap"] === true) return 0;
  const peerMeta = objectOf(document["peerDependenciesMeta"]);
  const declared = new Set([
    ...Object.keys(objectOf(document["dependencies"])),
    ...Object.keys(objectOf(document["optionalDependencies"])),
    ...Object.keys(objectOf(document["peerDependencies"])).filter((name) => objectOf(peerMeta[name])["optional"] !== true),
  ]);
  const bundle = document["bundleDependencies"] ?? document["bundledDependencies"];
  if (bundle === true) return 0;
  const bundled = new Set(Array.isArray(bundle) ? bundle.filter((name): name is string => typeof name === "string") : []);
  return [...declared].filter((name) => !bundled.has(name)).length;
}

/**
 * How many requirements an installer resolves fresh for one PyPI release: its `Requires-Dist`, less
 * those only an extra asks for (`; extra == "dev"`), which a launch without the extra never installs.
 * A release that declares none brings nothing with it to float.
 */
export function pypiFloatingDependencies(requiresDist: unknown): number {
  if (!Array.isArray(requiresDist)) return 0;
  // The marker is whatever follows the first `;`, cut off by hand so no pattern backtracks over registry text.
  const marker = (requirement: string) => (requirement.includes(";") ? requirement.slice(requirement.indexOf(";") + 1) : "");
  return requiresDist.filter((requirement) => typeof requirement === "string" && !/\bextra\s*==/.test(marker(requirement))).length;
}

/**
 * The registry or index `resolveArtifact` asks about an npm or PyPI reference, without a trailing
 * slash: the one the person running the audit configured, or the public one. Where a pin read on
 * this run came from, which the lock does not record.
 */
export function resolverRegistry(ecosystem: "npm" | "pypi", options: Pick<ResolveOptions, "npmRegistry" | "pypiIndex"> = {}): string {
  return ecosystem === "npm"
    ? (options.npmRegistry ?? resolverNpmRegistry()).replace(/\/+$/, "")
    : (options.pypiIndex ?? process.env["NULLADRIFT_PYPI_URL"] ?? PYPI_JSON_API).replace(/\/+$/, "");
}

export interface ResolveOptions {
  timeoutMs?: number;
  /**
   * The npm registry and PyPI index to ask, in place of the auditor's environment. `run` sets both:
   * its environment is the server's, which the server's config chooses.
   */
  npmRegistry?: string;
  pypiIndex?: string;
  /** Swappable for tests, which must not depend on a public registry being up. */
  fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 10_000;

async function getJson(url: string, options: ResolveOptions): Promise<unknown> {
  const response = await (options.fetch ?? fetch)(url, {
    // Identified, like every other request this tool makes: see USER_AGENT.
    headers: { accept: "application/json", "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  if (!response.ok) return undefined;
  return response.json();
}

/**
 * The registry's word on one version: its exact number and the integrity of its tarball.
 *
 * The endpoint takes a version or a dist-tag and resolves either; it does not take a range, so a
 * range gets no answer rather than one computed here with a semver implementation that might
 * disagree with npm's.
 */
async function resolveNpm(reference: ArtifactReference, options: ResolveOptions): Promise<ResolvedArtifact | undefined> {
  const asked = reference.requested ?? "latest";
  if (!NPM_EXACT.test(asked) && !NPM_TAG.test(asked)) return undefined;

  /*
   * The registry the person running the audit configured, which a mirror or an air-gapped site
   * needs. One the configuration under audit picks is not asked: see `fetchedElsewhere`.
   */
  const registry = resolverRegistry("npm", options);
  // One path segment, however many slashes a name holds: a second one would name another document.
  const body = (await getJson(`${registry}/${reference.name.replaceAll("/", "%2F")}/${encodeURIComponent(asked)}`, options)) as
    | { version?: unknown; dist?: { integrity?: unknown; shasum?: unknown } }
    | undefined;
  if (typeof body?.version !== "string") return undefined;

  const integrity =
    typeof body.dist?.integrity === "string" ? body.dist.integrity : typeof body.dist?.shasum === "string" ? `sha1:${body.dist.shasum}` : undefined;
  return {
    provenance: { ecosystem: "npm", name: reference.name, version: body.version, ...(integrity ? { integrity } : {}), ...requestedOf(reference) },
    // The same version document: whether it ships a shrinkwrap, and what it depends on.
    floatingDependencies: npmFloatingDependencies(body as Record<string, unknown>),
  };
}

/**
 * The registry's word on one release.
 *
 * A PyPI release is a set of files rather than one, and which of them an installer picks depends
 * on the platform. The one recorded is the source distribution when there is one and otherwise
 * the first universal wheel by name -- a choice that stays put when somebody later uploads a
 * wheel for another platform, which PyPI allows and which would otherwise read as a change.
 */
async function resolvePypi(reference: ArtifactReference, options: ResolveOptions): Promise<ResolvedArtifact | undefined> {
  if (reference.requested !== undefined && !PYPI_EXACT.test(reference.requested)) return undefined;

  const base = resolverRegistry("pypi", options);
  const url = reference.requested ? `${base}/${reference.name}/${encodeURIComponent(reference.requested)}/json` : `${base}/${reference.name}/json`;
  const body = (await getJson(url, options)) as
    | { info?: { version?: unknown; requires_dist?: unknown }; urls?: Array<{ filename?: unknown; packagetype?: unknown; digests?: { sha256?: unknown } }> }
    | undefined;
  if (typeof body?.info?.version !== "string") return undefined;

  const files = (body.urls ?? []).filter((file) => typeof file.filename === "string");
  const chosen =
    files.find((file) => file.packagetype === "sdist") ??
    files.filter((file) => /-none-any\.whl$/.test(file.filename as string)).sort((a, b) => (a.filename as string).localeCompare(b.filename as string))[0];
  const sha = chosen?.digests?.sha256;
  const published = Object.fromEntries(
    files
      .filter((file) => typeof file.digests?.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.digests.sha256 as string))
      .map((file) => [file.filename as string, `sha256:${file.digests!.sha256 as string}`] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return {
    provenance: {
      ecosystem: "pypi",
      name: reference.name,
      version: body.info.version,
      ...(typeof sha === "string" && /^[a-f0-9]{64}$/.test(sha) ? { integrity: `sha256:${sha}` } : {}),
      ...requestedOf(reference),
      ...(Object.keys(published).length > 0 ? { files: published } : {}),
    },
    // The same answer: the release's own metadata, as its uploader sent it.
    floatingDependencies: pypiFloatingDependencies(body.info.requires_dist),
  };
}

/**
 * The same invocation, made to run the image the pin names rather than whatever its tag gives.
 *
 * The digest is what this tool asked the registry for, and the daemon was never asked: a registry
 * could answer the auditor's request with the approved manifest and the daemon's with another,
 * and `docker run` also uses a local image under the tag without pulling at all. Naming the
 * digest makes the image that is audited the image that was pinned -- content-addressed, so no
 * registry and no cache can substitute it. The tag is kept beside it for whoever reads the
 * command; the digest is what the runtime goes by.
 *
 * Only for the audit's own launch. What is written to the lock is the configuration as written.
 */
export function launchPinned(transport: ConfiguredStdio, provenance: LockedProvenance | undefined): ConfiguredStdio | undefined {
  if (provenance?.ecosystem !== "oci" || provenance.integrity === undefined || !/^sha256:[a-f0-9]{64}$/.test(provenance.integrity)) return undefined;
  // `cmd /c docker run ...`: the image is named by digest inside the command line cmd.exe runs.
  const through = throughCmd(transport);
  if (through !== undefined) {
    const inner = launchPinned(through.inner, provenance);
    return inner === undefined ? undefined : { ...transport, args: [...through.prefix, inner.command, ...inner.args] };
  }
  const name = commandName(transport.command);
  if ((name !== "docker" && name !== "podman") || transport.args[0] !== "run") return undefined;
  const { positional, index } = firstPositional(transport.args.slice(1), DOCKER_VALUE_FLAGS, [], DOCKER_VALUE_SHORT);
  if (positional === undefined || index === undefined) return undefined;
  const image = splitImage(positional);
  if (!image || image.digest) return undefined;
  const args = [...transport.args];
  args[index + 1] = `${positional}@${provenance.integrity}`;
  return { ...transport, args };
}

/** Where an image's manifest lives. Docker Hub's short names expand the way `docker pull` does. */
export function imageLocation(name: string): { host: string; repository: string } {
  const parts = name.split("/");
  const first = parts[0]!;
  const hasHost = parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost");
  let host = hasHost ? first : "registry-1.docker.io";
  if (host === "docker.io" || host === "index.docker.io") host = "registry-1.docker.io";
  let repository = hasHost ? parts.slice(1).join("/") : name;
  if (host === "registry-1.docker.io" && !repository.includes("/")) repository = `library/${repository}`;
  return { host, repository };
}

function bearerChallenge(header: string | null): { realm: string; service?: string; scope?: string } | undefined {
  if (!header || !/^bearer\s/i.test(header)) return undefined;
  const fields: Record<string, string> = {};
  for (const match of header.slice(7).matchAll(/(\w+)="([^"]*)"/g)) fields[match[1]!.toLowerCase()] = match[2]!;
  if (!fields["realm"]?.startsWith("https://")) return undefined;
  return { realm: fields["realm"], service: fields["service"], scope: fields["scope"] };
}

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** Redirects followed for one registry request, as `docker pull` allows. */
const MAX_REGISTRY_REDIRECTS = 5;
/** More than a registry's token answer holds. */
const MAX_TOKEN_BYTES = 64 * 1024;

/*
 * The registry's host comes from an image name in a configuration or in a plugin, and its token
 * service's from the registry's answer, so neither is the auditor's choice. Every request to them
 * goes through the address guard (`addressGuardedFetch`): HTTPS only, never to a loopback,
 * link-local or metadata address, as written or as resolved.
 */
const guardedFetch = addressGuardedFetch();

/**
 * One request to an image registry or its token service, following redirects by hand: each hop
 * HTTPS and held to the same guard, at most `MAX_REGISTRY_REDIRECTS` of them, and the
 * `Authorization` header sent only to the origin it was given for. Nothing when a hop is refused.
 */
async function registryRequest(address: string, method: "GET" | "HEAD", headers: Record<string, string>, options: ResolveOptions, signal: AbortSignal): Promise<Response | undefined> {
  const doFetch = options.fetch ?? guardedFetch;
  let url = new URL(address);
  const origin = url.origin;
  for (let hop = 0; hop <= MAX_REGISTRY_REDIRECTS; hop += 1) {
    if (url.protocol !== "https:" || forbiddenHost(url)) return undefined;
    const sent = url.origin === origin ? headers : Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== "authorization"));
    const response = await doFetch(url.toString(), { method, headers: sent, redirect: "manual", signal });
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => {});
    if (location === null) return undefined;
    try {
      url = new URL(location, url);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** A token service's JSON answer, read up to `MAX_TOKEN_BYTES`, or nothing. */
async function boundedJson(response: Response): Promise<unknown> {
  if (!response.ok || response.body === null) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_TOKEN_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

/**
 * What a tag points at right now, by digest, the way `docker pull` would find out.
 *
 * Anonymous only. A private image needs credentials this tool does not hold and should not go
 * looking for, so it gets no answer -- and an image named by digest needs no lookup at all.
 */
async function resolveOci(reference: ArtifactReference, options: ResolveOptions): Promise<LockedProvenance | undefined> {
  if (reference.digest) return { ecosystem: "oci", name: reference.name, integrity: reference.digest, ...requestedOf(reference) };

  const { host, repository } = imageLocation(reference.name);
  const url = `https://${host}/v2/${repository}/manifests/${encodeURIComponent(reference.requested ?? "latest")}`;
  const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const ask = (authorization?: string) =>
    registryRequest(url, "HEAD", { accept: MANIFEST_TYPES, "user-agent": USER_AGENT, ...(authorization ? { authorization } : {}) }, options, signal);

  let response = await ask();
  if (response?.status === 401) {
    const challenge = bearerChallenge(response.headers.get("www-authenticate"));
    if (!challenge) return undefined;
    const tokenUrl = new URL(challenge.realm);
    if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
    tokenUrl.searchParams.set("scope", challenge.scope ?? `repository:${repository}:pull`);
    const answer = await registryRequest(tokenUrl.toString(), "GET", { accept: "application/json", "user-agent": USER_AGENT }, options, signal);
    const grant = (answer ? await boundedJson(answer) : undefined) as { token?: unknown; access_token?: unknown } | undefined;
    const token = typeof grant?.token === "string" ? grant.token : typeof grant?.access_token === "string" ? grant.access_token : undefined;
    if (!token) return undefined;
    response = await ask(`Bearer ${token}`);
  }
  if (!response?.ok) return undefined;

  const digest = response.headers.get("docker-content-digest");
  if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) return undefined;
  return { ecosystem: "oci", name: reference.name, integrity: digest, ...requestedOf(reference) };
}

/**
 * A file reference, hashed, or why it could not be.
 *
 * The path as written has to be a regular file. When it is not, the runtime does not stop: `node
 * ./server.js` runs `./server.js.js` when `server.js` is missing and `./server.js/index.js` when it
 * is a directory, and `python x.py` runs `x.py/__main__.py`. Rather than reimplement each
 * runtime's search and risk disagreeing with it, the only resolution this accepts is the path
 * itself; anything the runtime would find in its place is reported, and a pin that existed is a
 * change (see `provenanceOf` in audit.ts), not a gap.
 */
export async function fileArtifact(reference: ArtifactReference, pinned?: string): Promise<LockedProvenance | Unreadable> {
  if (!reference.path) return { problem: "has no path" };
  // `pinned`: what the lock holds, kept while the file's bytes match it; see `hashRegularFile`.
  const read = await hashRegularFile(reference.path, undefined, pinned);
  if ("problem" in read) return read;
  return { ecosystem: "file", name: reference.name, integrity: read.integrity };
}

async function resolveFile(reference: ArtifactReference): Promise<LockedProvenance | undefined> {
  const read = await fileArtifact(reference);
  return "problem" in read ? undefined : read;
}

function requestedOf(reference: ArtifactReference): { requested?: string } {
  return reference.requested === undefined ? {} : { requested: reference.requested };
}

/**
 * The artifact behind a reference, and for an npm or PyPI release how many of its dependencies
 * float, or nothing if it could not be established. Never throws.
 */
export async function resolveArtifact(reference: ArtifactReference, options: ResolveOptions = {}): Promise<ResolvedArtifact | undefined> {
  const pinned = (provenance: LockedProvenance | undefined) => (provenance ? { provenance } : undefined);
  try {
    switch (reference.ecosystem) {
      case "npm":
        return await resolveNpm(reference, options);
      case "pypi":
        return await resolvePypi(reference, options);
      case "oci":
        return pinned(await resolveOci(reference, options));
      case "file":
        return pinned(await resolveFile(reference));
    }
  } catch {
    return undefined;
  }
}

/** The artifact behind a reference, or nothing if it could not be established. Never throws. */
export async function resolveReference(reference: ArtifactReference, options: ResolveOptions = {}): Promise<LockedProvenance | undefined> {
  return (await resolveArtifact(reference, options))?.provenance;
}

/**
 * The pin to keep when this run could not establish one.
 *
 * Only when the invocation asks for exactly what was pinned, and asks for something that can
 * only ever mean one set of bytes. A floating request carried forward would claim yesterday's
 * version for code that may have moved since; an exact one carried forward is true by the
 * registry's own rule. Without this, accepting a review while a registry was unreachable would
 * quietly drop every pin in the file.
 */
export function carriedForward(previous: LockedProvenance | undefined, reference: ArtifactReference): LockedProvenance | undefined {
  if (!previous) return undefined;
  if (previous.ecosystem !== reference.ecosystem || previous.name !== reference.name) return undefined;
  if (previous.requested !== reference.requested || !isExact(reference)) return undefined;
  return previous;
}
