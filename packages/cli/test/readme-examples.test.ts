/**
 * What the README tells people to copy, held to what the README and SECURITY.md say it does.
 *
 * The scheduled `issue` example ran `check` and `issue` as two steps of one job, which keeps the
 * write token out of the servers' environment and nothing more: a server can leave a process
 * running, or append to the files the runner reads between steps, and reach the next step either
 * way. Every example that delivers a report now does it from a job that starts no server.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const README = await readFile(`${ROOT}README.md`, "utf8");
const SECURITY = await readFile(`${ROOT}SECURITY.md`, "utf8");

/** Every fenced YAML block in the README that parses to a mapping. */
const blocks = [...README.matchAll(/```ya?ml\n([\s\S]*?)```/g)].flatMap((match) => {
  try {
    const value = parse(match[1]!) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? [value as Record<string, unknown>] : [];
  } catch {
    return [];
  }
});

interface Step {
  uses?: string;
  run?: string;
  with?: { command?: string };
}

/** What one GitHub Actions step of nulladrift's does: start servers, deliver a report, or neither. */
function role(step: Step): "starts servers" | "delivers" | undefined {
  if (step.uses?.startsWith("Nulladrift/nulladrift@")) {
    const command = step.with?.command ?? "check";
    return command === "comment" || command === "issue" ? "delivers" : "starts servers";
  }
  if (typeof step.run === "string") {
    if (/nulladrift\S*"?\s+(comment|issue)\b/.test(step.run)) return "delivers";
    if (/nulladrift\S*"?\s+(check|push|init|review)\b/.test(step.run)) return "starts servers";
  }
  return undefined;
}

describe("the README's workflows", () => {
  const workflows = blocks.filter((block) => typeof block["jobs"] === "object" && block["jobs"] !== null);

  it("include ones that deliver a report", () => {
    const delivering = workflows.flatMap((workflow) => Object.values(workflow["jobs"] as Record<string, { steps?: Step[] }>)).filter((job) => (job.steps ?? []).some((step) => role(step) === "delivers"));
    expect(delivering.length).toBeGreaterThanOrEqual(2);
  });

  it("never deliver a report from the job whose steps started the servers", () => {
    for (const workflow of workflows) {
      for (const [name, job] of Object.entries(workflow["jobs"] as Record<string, { steps?: Step[] }>)) {
        const roles = (job.steps ?? []).map(role);
        expect(roles.includes("delivers") && roles.includes("starts servers"), `job ${name}`).toBe(false);
      }
    }
  });

  it("deliver in GitLab from a job of its own too", () => {
    const jobs = blocks.flatMap((block) => Object.entries(block).filter(([, job]) => typeof job === "object" && job !== null && Array.isArray((job as { script?: unknown }).script)));
    const scripts = jobs.map(([name, job]) => [name, ((job as { script: string[] }).script).join("\n")] as const);
    expect(scripts.some(([, script]) => /nulladrift\S*"?\s+issue\b/.test(script))).toBe(true);
    for (const [name, script] of scripts) {
      const delivers = /nulladrift\S*"?\s+(issue|comment)\b/.test(script);
      const starts = /nulladrift\S*"?\s+(check|push)\b/.test(script);
      expect(delivers && starts, `job ${name}`).toBe(false);
    }
  });
});

describe("what SECURITY.md and the README say", () => {
  it("name the files a runner reads between steps as a way into the next step", () => {
    expect(SECURITY).toContain("`GITHUB_PATH` and `GITHUB_ENV`");
    expect(README).toContain("(`GITHUB_PATH`, `GITHUB_ENV`)");
  });

  it("say plainly that run --enforce filters what passes through it and contains nothing", () => {
    expect(README).toContain("`--enforce` filters what passes through `run`: the server's stdin and stdout. It is not a boundary\nagainst the server's own code.");
    expect(SECURITY).toContain("It is not a boundary against the server's\n  code.");
  });
});
