import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { defineConfig, type Options } from "tsup";

type Plugin = NonNullable<Options["esbuildPlugins"]>[number];

/*
 * Every runtime dependency is bundled, and the published package declares none.
 *
 * Left external, they were resolved again by every install: the Action, the CI integrations and
 * `npx` each took whatever the caret ranges matched that day, a release hours old and never tested
 * here included, and ran it with the job's tokens. Bundled, what is published is the tree the
 * lockfile pinned and CI tested, built from the tag, and the release's integrity and provenance
 * cover all of it. Not an npm-shrinkwrap.json, which npm reads and pnpm, Yarn and Bun do not, and
 * which pnpm cannot write from a workspace's lockfile.
 *
 * Each bundled package's licence goes beside the bundle (`THIRD-PARTY-LICENSES`), from the files the
 * bundle was actually built from: MIT, ISC, BSD-3-Clause and Apache-2.0, each of which asks that its
 * notice travel with the code.
 */
export default defineConfig({
  // One entry: the whole product is `npx nulladrift`.
  entry: ["src/index.ts"],
  format: ["esm"],
  platform: "node",
  target: "node22",
  sourcemap: true,
  clean: true,
  noExternal: [/./],
  // One file: a dependency's dynamic import (the MCP client's of jose) is inlined, not split out.
  splitting: false,
  /*
   * Bundled CommonJS (cross-spawn and what it needs) calls `require` for Node's own modules, which an
   * ES module does not have: esbuild's stand-in throws "Dynamic require is not supported" unless
   * a real one is in scope.
   */
  banner: { js: 'import { createRequire as __nulladriftCreateRequire } from "node:module";\nconst require = __nulladriftCreateRequire(import.meta.url);' },
  esbuildOptions(options) {
    options.metafile = true;
  },
  esbuildPlugins: [thirdPartyLicenses()],
});

/** The folder of the package a bundled file belongs to, and its name, from where it sits in node_modules. */
function packageOf(file: string): { name: string; root: string } | undefined {
  const parts = file.split(/[\\/]/);
  const at = parts.lastIndexOf("node_modules");
  if (at < 0 || at + 1 >= parts.length) return undefined;
  const scoped = parts[at + 1]!.startsWith("@");
  const name = scoped ? `${parts[at + 1]}/${parts[at + 2]}` : parts[at + 1]!;
  return { name, root: parts.slice(0, at + (scoped ? 3 : 2)).join(sep) };
}

/** Writes `THIRD-PARTY-LICENSES` beside the bundle: each package it holds, its licence, and the licence's text. */
function thirdPartyLicenses(): Plugin {
  return {
    name: "third-party-licenses",
    setup(build) {
      build.onEnd((result) => {
        if (result.errors.length > 0 || result.metafile === undefined) return;
        const base = resolve(build.initialOptions.absWorkingDir ?? process.cwd());
        const packages = new Map<string, { version: string; license: string; texts: string[] }>();
        for (const input of Object.keys(result.metafile.inputs)) {
          const found = packageOf(input);
          if (found === undefined) continue;
          const root = resolve(base, found.root);
          const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name: string; version: string; license?: unknown };
          const key = `${manifest.name}@${manifest.version}`;
          if (packages.has(key)) continue;
          const files = readdirSync(root)
            .filter((name) => /^(licen[cs]e|copying|notice)(\.|$)/i.test(name))
            .sort();
          if (files.length === 0) throw new Error(`${key} is bundled and ships no licence file to carry with it`);
          packages.set(key, {
            version: manifest.version,
            license: typeof manifest.license === "string" ? manifest.license : "see the text below",
            texts: files.map((name) => readFileSync(join(root, name), "utf8").trim()),
          });
        }
        const sections = [...packages.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [`${key} (${entry.license})`, "", ...entry.texts].join("\n"));
        // Before tsup writes the bundle: on a clean checkout the folder does not exist yet.
        const out = resolve(base, build.initialOptions.outdir ?? "dist");
        mkdirSync(out, { recursive: true });
        writeFileSync(
          join(out, "THIRD-PARTY-LICENSES"),
          [
            "nulladrift bundles the packages below into dist/index.js. Each is under its own licence, given here",
            "with its notice, as it was in the package the bundle was built from.",
            "",
            sections.join(`\n\n${"-".repeat(80)}\n\n`),
            "",
          ].join("\n"),
        );
      });
    },
  };
}
