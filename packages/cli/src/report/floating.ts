import { visibleControls } from "../lib/ui";
import type { FloatingRequest } from "../lock/provenance";
import type { FloatingDependencies, FloatingServer } from "./types";

/**
 * What to say about a server configured with no exact version, and what to write instead.
 *
 * The same sentence in `init`, `check` and `push`, because it is about the configuration, which
 * is the same whichever command read it. It names the release that runs now when this run found
 * one, so taking the advice does not change which code runs today: the build stops moving when
 * upstream does, and moves again when somebody changes the version, in a pull request that says
 * so.
 *
 * The package name is the configuration's, so a pull request's, and the version is the
 * registry's. Both are escaped like any text this tool did not write.
 */
export function floatingLine(entry: FloatingRequest): string {
  const instead =
    entry.exact !== undefined
      ? `Write it as ${entry.exact}, which is what runs now.`
      : entry.ecosystem === "oci"
        ? `Write it by digest, as ${entry.name}@sha256:<digest>.`
        : `Write it with an exact version, as ${entry.name}${entry.ecosystem === "pypi" ? "==" : "@"}<version>.`;
  return visibleControls(
    `${entry.asked} runs whatever version was published last, so a new release can show up as drift, and fail the build, with no change to the config. ${instead}`,
  );
}

/** One note per server, for `push`, which has no report of its own to put them in. */
export function floatingNotes(floating: FloatingServer[]): string[] {
  return floating.map((entry) => `${visibleControls(entry.server)}: ${floatingLine(entry)}`);
}

/**
 * What to say about a server pinned to one exact release whose dependencies are not, and how to
 * pin them too. The same sentence in `init`, `check`, `push` and every report that carries it.
 *
 * The fix is anything that installs the tree from a record of it: an image named by digest, which
 * holds the whole filesystem, or a lockfile. For npm that is a release that ships its own
 * `npm-shrinkwrap.json`, or the project's own install with its lockfile committed, which `npx`
 * runs before asking any registry. For PyPI, a project environment installed from a committed
 * lock, and run from there rather than through `uvx`.
 *
 * Escaped: the package name is the configuration's and the version the registry's.
 */
export function floatingDependenciesLine(entry: FloatingDependencies): string {
  const spec = `${entry.name}${entry.ecosystem === "pypi" ? "==" : "@"}${entry.version}`;
  const one = entry.dependencies === 1;
  const fromLockfile =
    entry.ecosystem === "npm"
      ? "install it from a lockfile: a release that ships npm-shrinkwrap.json, or a project install with a committed lockfile"
      : "install it from a lockfile, such as a project environment installed from a committed uv.lock";
  return visibleControls(
    `${spec} is pinned, but ${one ? "its one dependency resolves" : `its ${entry.dependencies} dependencies resolve`} at launch, ` +
      `so a new release of ${one ? "it" : "one"} can change what runs with mcp.lock unchanged. ` +
      `To pin ${one ? "it" : "them"} too, run the server from a container image pinned by digest, or ${fromLockfile}.`,
  );
}

/** One note per server, for `push`, like `floatingNotes`. */
export function floatingDependenciesNotes(entries: FloatingDependencies[]): string[] {
  return entries.map((entry) => `${visibleControls(entry.server)}: ${floatingDependenciesLine(entry)}`);
}
