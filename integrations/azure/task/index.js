// The Azure Pipelines task: runs nulladrift check, publishes the findings as test results, and
// fails the step on drift. No task library: inputs arrive as INPUT_* variables, and results are
// reported with logging commands, so the task has nothing to install.
"use strict";
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const input = (name, fallback) => {
  const value = process.env[`INPUT_${name.toUpperCase()}`];
  return value === undefined || value === "" ? fallback : value;
};
const version = input("version", "0.19.0");
const args = input("args", "").split(/\s+/).filter(Boolean);
const junit = input("junit", "true").toLowerCase() === "true";

if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.log(`##vso[task.complete result=Failed;]version must be an exact release, got ${version}`);
  process.exit(2);
}
const command = process.platform === "win32" ? "npx.cmd" : "npx";
const run = spawnSync(command, ["-y", `nulladrift@${version}`, "check", ...(junit ? ["--junit"] : []), ...args], {
  encoding: "utf8",
  stdio: ["ignore", junit ? "pipe" : "inherit", "inherit"],
  shell: process.platform === "win32",
});
if (junit && typeof run.stdout === "string") {
  const file = join(process.env.AGENT_TEMPDIRECTORY || process.cwd(), "nulladrift.xml");
  writeFileSync(file, run.stdout);
  console.log(`##vso[results.publish type=JUnit;mergeResults=false;resultFiles=${file};testRunTitle=nulladrift check;]`);
}
const code = run.status ?? 2;
if (code !== 0) console.log(`##vso[task.complete result=Failed;]nulladrift check exited ${code}: ${code === 1 ? "an MCP server changed since mcp.lock was approved" : "the audit could not be completed"}`);
process.exit(code);
