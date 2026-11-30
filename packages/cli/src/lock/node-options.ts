/**
 * Reading Node's own options: on an interpreter's command line, in `NODE_OPTIONS`, and in npm's
 * `node-options` setting, which npm copies into `NODE_OPTIONS` for whatever `npx` starts.
 *
 * Two questions are asked of them. Which files they load before the entry point, so those can be
 * hashed beside it; and whether they load anything at all, so a setting nobody pinned can be told
 * apart from one that only sizes the heap.
 */
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

/** The flags that load a module or a file before the entry point runs. */
export const PRELOAD_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--preload"]);
/** The flags that read an environment file, which may itself set `NODE_OPTIONS`. */
export const ENV_FILE_FLAGS = new Set(["--env-file", "--env-file-if-exists"]);

/**
 * Options that tune the process without loading anything into it. A `node-options` made only of
 * these is how projects raise the heap limit, and is not a reason to call a server unverified.
 * Anything else is assumed to load code until it is shown not to: the list of Node options that
 * can (`--require`, `--import`, `--openssl-config`, `--snapshot-blob`, `--inspect=0.0.0.0`, ...)
 * grows with Node, and a list of the harmless ones fails safe when it does.
 */
const HARMLESS = new RegExp(
  "^--(?:" +
    [
      "max-old-space-size=\\d+", "max-semi-space-size=\\d+", "stack-size=\\d+", "max-http-header-size=\\d+",
      "unhandled-rejections=[a-z-]+", "dns-result-order=[a-z-]+", "disable-warning=[\\w-]+", "disable-proto=[a-z]+",
      "tls-min-v1\\.[0-3]", "tls-max-v1\\.[0-3]", "no-warnings", "no-deprecation", "trace-warnings", "trace-deprecation",
      "trace-uncaught", "trace-exit", "throw-deprecation", "pending-deprecation", "enable-source-maps", "use-openssl-ca",
      "use-bundled-ca", "use-system-ca", "no-experimental-fetch", "no-network-family-autoselection", "expose-gc",
      "zero-fill-buffers", "abort-on-uncaught-exception", "force-fips", "enable-fips", "no-addons", "no-global-search-paths",
      "frozen-intrinsics", "report-on-fatalerror", "report-uncaught-exception", "report-compact",
    ].join("|") +
    ")$",
);

/** Whitespace-separated, with double or single quotes holding a value together, as Node splits `NODE_OPTIONS`. */
export function splitOptions(value: string): string[] {
  const out: string[] = [];
  for (const match of value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(match[1] ?? match[2] ?? match[3] ?? "");
  return out;
}

/** Whether a `NODE_OPTIONS` value does anything beyond tuning the process. */
export function optionsLoadCode(value: string): boolean {
  return splitOptions(value).some((token) => {
    const [flag, ...rest] = token.split("=");
    const normalized = rest.length > 0 ? `${flag!.replace(/_/g, "-")}=${rest.join("=")}` : flag!.replace(/_/g, "-");
    return !HARMLESS.test(normalized);
  });
}

/**
 * `--flag value` and `--flag=value` pairs for the flags asked about, up to the first argument that
 * is not an option (the script, after which the arguments are the script's own).
 */
export function flagValues(args: readonly string[], wanted: ReadonlySet<string>, valueFlags: ReadonlySet<string>): Array<{ flag: string; value: string }> {
  const out: Array<{ flag: string; value: string }> = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--" || !arg.startsWith("-") || arg.length === 1) break;
    const equals = arg.indexOf("=");
    const flag = arg.startsWith("--") && equals > 0 ? arg.slice(0, equals) : arg;
    if (arg.startsWith("--") && equals > 0) {
      if (wanted.has(flag)) out.push({ flag, value: arg.slice(equals + 1) });
      continue;
    }
    if (valueFlags.has(arg) || wanted.has(arg)) {
      const value = args[index + 1];
      if (wanted.has(arg) && value !== undefined) out.push({ flag: arg, value });
      index += 1;
    }
  }
  return out;
}

/**
 * Where a preload names a file rather than a package, its path; otherwise nothing.
 *
 * Node's rule, not a guess from the shape: `./x`, `../x`, an absolute path or a `file:` URL is a
 * file, and anything else -- `dotenv/config`, `tsx` -- is a package found in `node_modules`, which
 * is as far outside the pin as the server's own `require`s are.
 */
export function preloadPath(value: string): string | undefined {
  if (value.startsWith("file:")) {
    try {
      return fileURLToPath(value);
    } catch {
      return undefined;
    }
  }
  if (isAbsolute(value) || /^\.\.?[\\/]/.test(value)) return value;
  return undefined;
}
