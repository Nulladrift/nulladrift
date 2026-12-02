/**
 * `nulladrift verify-evidence <bundle>`: check a control plane's evidence bundle without it.
 *
 * Offline and read-only: it reads one file, fetches nothing and starts nothing, so it runs on an
 * auditor's machine, an air-gapped one included. The bundle comes from the party being audited, so
 * everything printed from it has its control characters made visible first.
 *
 * Exit 0 when every proof in the bundle holds; 1 when one does not, or with `--strict` when a
 * reading has none that covers its contents; 2 when the file is not a bundle.
 */
import { readFile, stat } from "node:fs/promises";
import { verifyBundle, bundleSchema, type BundleResult, type ReadingResult } from "../evidence/verify";
import { EXIT_CLEAN, EXIT_DRIFT, EXIT_INCOMPLETE, type ExitCode } from "../lib/exit";
import { bold, dim, green, red, visibleControls, yellow } from "../lib/ui";

/** 200 readings of up to 16 MB each is the most a control plane writes; past this, read a shorter period. */
const MAX_BUNDLE_BYTES = 1024 * 1024 * 1024;

export interface VerifyEvidenceOptions {
  bundle: string | undefined;
  json?: boolean;
  /** Fail on a reading whose contents no provider signed, not only on a proof that does not hold. */
  strict?: boolean;
}

const MARK: Record<ReadingResult["outcome"], string> = { contents: green("✓"), build: yellow("~"), unsigned: yellow("?"), failed: red("✗") };

function when(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? visibleControls(iso) : `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The report's period as days: `to` is the instant after its last day, so the last day is the one before it. */
function period(from: string, to: string): string {
  const day = (ms: number) => (Number.isNaN(ms) ? "?" : new Date(ms).toISOString().slice(0, 10));
  return `${day(Date.parse(from))} to ${day(Date.parse(to) - 1)}`;
}

const readings = (count: number) => `${count} ${count === 1 ? "reading" : "readings"}`;

function line(reading: ReadingResult): string {
  const where = [reading.project, reading.ref, reading.commit?.slice(0, 12)].filter(Boolean).join(" ");
  const what =
    reading.outcome === "contents"
      ? `${reading.provider} signed the build and these exact contents (${reading.repository})`
      : reading.outcome === "build"
        ? `${reading.provider} signed the build (${reading.repository}), not the contents`
        : (reading.reason ?? "");
  return `  ${MARK[reading.outcome]} ${when(reading.recordedAt)}  ${visibleControls(where)}  ${visibleControls(what)}`;
}

function render(result: BundleResult): string {
  const { counts } = result;
  const out = [
    `${bold("nulladrift verify-evidence")}  ${visibleControls(result.organization.name)} (${visibleControls(result.organization.slug)}), ${period(result.from, result.to)}`,
    "",
    ...result.readings.map(line),
    "",
    `${readings(result.readings.length)} behind the period's changes: ${counts.contents} with contents signed, ${counts.build} with only the build signed, ${counts.unsigned} unsigned, ${counts.failed} failed.`,
  ];
  if (result.readings.length === 0) out.splice(2, 1, dim("  No reading observed a change in this period."));
  if (result.readingsTotal > result.readings.length) {
    out.push(yellow(`This bundle holds ${result.readings.length} of ${readings(result.readingsTotal)}. Download a shorter period for the rest.`));
  }
  out.push(
    "",
    dim("What this rests on:"),
    dim("  - The keys are the ones the control plane kept when each token verified. To check one was the provider's,"),
    dim(`    compare it with what ${result.issuers.length > 0 ? result.issuers.map((issuer) => visibleControls(issuer)).join(", ") : "the provider"} publishes at /.well-known/openid-configuration.`),
    dim("  - Who ruled on each change is the control plane's record. This checks the readings the rulings rest on."),
  );
  return `${out.join("\n")}\n`;
}

export async function runVerifyEvidence(options: VerifyEvidenceOptions): Promise<ExitCode> {
  if (!options.bundle) {
    process.stderr.write(`${red("verify-evidence needs a file: the evidence bundle the control plane's evidence report downloads.")}\n`);
    return EXIT_INCOMPLETE;
  }
  let result: BundleResult;
  try {
    if ((await stat(options.bundle)).size > MAX_BUNDLE_BYTES) throw new Error("it is larger than a bundle the control plane writes; download a shorter period");
    const parsed = bundleSchema.safeParse(JSON.parse(await readFile(options.bundle, "utf8")));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(`it is not an evidence bundle (${issue?.path.join(".") || "root"}: ${issue?.message})`);
    }
    result = verifyBundle(parsed.data);
  } catch (error) {
    process.stderr.write(`${red(`verify-evidence: cannot use ${visibleControls(options.bundle)}:`)} ${visibleControls((error as Error).message)}\n`);
    return EXIT_INCOMPLETE;
  }

  process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : render(result));
  if (result.counts.failed > 0) return EXIT_DRIFT;
  if (options.strict && result.counts.build + result.counts.unsigned > 0) return EXIT_DRIFT;
  return EXIT_CLEAN;
}
