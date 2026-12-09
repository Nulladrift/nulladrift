/**
 * What actually gets published. These failures only surface at `npm publish` time otherwise,
 * which is the worst moment to find them.
 */
import { access, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const manifest = JSON.parse(await readFile(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as {
  name: string;
  bin: Record<string, string>;
  files: string[];
  scripts: Record<string, string>;
  publishConfig?: { access?: string } | undefined;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies: Record<string, string>;
};

const exists = async (relative: string): Promise<boolean> =>
  access(fileURLToPath(new URL(relative, import.meta.url)))
    .then(() => true)
    .catch(() => false);

describe("the published package", () => {
  it("publishes under a name this project owns", () => {
    /*
     * `mcp-audit`, the obvious name, is an unrelated package on npm. Telling people to
     * `npx` a name we do not control would run someone else's code, the exact hazard this
     * tool exists to flag. `nulladrift` was checked free on npm before it was adopted.
     */
    expect(manifest.name).toBe("nulladrift");
    // Unscoped, so no publishConfig.access is needed and `npx nulladrift` needs no prefix.
    expect(manifest.name.startsWith("@")).toBe(false);
    expect(manifest.publishConfig).toBeUndefined();
  });

  it("still installs a short command", () => {
    expect(Object.keys(manifest.bin)).toEqual(["nulladrift"]);
  });

  it("ships the files it says it ships", async () => {
    expect(manifest.files).toEqual(expect.arrayContaining(["dist", "README.md", "LICENSE"]));
    // Both live at the repo root and are copied in by prepack.
    expect(manifest.scripts["prepack"]).toContain("README.md");
    expect(manifest.scripts["prepack"]).toContain("LICENSE");
    expect(await exists("../../../README.md")).toBe(true);
    expect(await exists("../../../LICENSE")).toBe(true);
  });

  /*
   * Declared, they were resolved again by every install, the Action's and `npx`'s included: whatever
   * the ranges matched that day, a release hours old and never tested here among them, ran with the
   * job's tokens. Bundled, an install of a release is the tree this lockfile pinned. CI checks the
   * packed bundle imports nothing but Node's own modules and installs alone.
   */
  it("declares no runtime dependency, and bundles every one it has", async () => {
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.optionalDependencies).toBeUndefined();
    expect(manifest.peerDependencies).toBeUndefined();
    for (const name of ["@modelcontextprotocol/client", "smol-toml", "yaml", "zod"]) expect(manifest.devDependencies[name], name).toBeDefined();
    const config = await readFile(fileURLToPath(new URL("../tsup.config.ts", import.meta.url)), "utf8");
    expect(config).toMatch(/noExternal: \[\/\.\/\]/);
    expect(config).toContain("THIRD-PARTY-LICENSES");
  });

  it("declares the MIT licence the README promises", async () => {
    const license = await readFile(fileURLToPath(new URL("../../../LICENSE", import.meta.url)), "utf8");
    expect(license).toContain("MIT License");
    expect(await readFile(fileURLToPath(new URL("../../../README.md", import.meta.url)), "utf8")).toContain("MIT");
  });
});
