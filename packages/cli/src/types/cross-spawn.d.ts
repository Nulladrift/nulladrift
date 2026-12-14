/**
 * cross-spawn's one export, as `run` uses it: Node's `spawn`, with the command found and quoted for
 * cmd.exe on Windows. Declared here rather than taken from `@types/cross-spawn`, which would be a
 * package in the lockfile for one signature.
 */
declare module "cross-spawn" {
  import type { spawn } from "node:child_process";
  const crossSpawn: typeof spawn;
  export default crossSpawn;
}
