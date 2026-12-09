import type { PluginCodeFile, PluginCodeServer } from "../plugins/code";

/**
 * How the code a plugin's own server runs was read as text, in plain sentences: the files read in
 * full, then each file a bound or its kind kept from being read in full, with why. The same in
 * `init`, `check` and the Markdown report. Its passages are listed with the plugin's steering, so
 * this only counts them. File names are the plugin's: the caller escapes each line as text this
 * tool did not write.
 *
 * Nothing for a report written before a plugin's code was read, which has no `read` to describe.
 */
export function codeReadLines(entry: Pick<PluginCodeServer, "read">): string[] {
  const read = entry.read;
  if (read === undefined) return [];
  if (read.length === 0) return ["None of its code was read as text: its definition names no file of the plugin, only a folder or a script its package runs."];
  const lines: string[] = [];
  const whole = read.filter((file) => file.note === undefined);
  if (whole.length > 0) lines.push(`Read as text for passages to the model: ${whole.map(label).join(", ")}.`);
  for (const file of read) if (file.note !== undefined) lines.push(`${label(file)} ${file.note}.`);
  return lines;
}

function label(file: PluginCodeFile): string {
  const about: string[] = [];
  if (file.loadedBy !== undefined) about.push(`loaded by ${file.loadedBy}`);
  if (file.more !== undefined) about.push(`${file.passages} of ${file.passages + file.more} passage(s) kept`);
  else if (file.passages > 0) about.push(`${file.passages} passage(s)`);
  return about.length > 0 ? `${file.file} (${about.join(", ")})` : file.file;
}

function listed(tools: number | undefined): string {
  return tools === undefined ? "its tools" : tools === 0 ? "no tools" : `${tools} tool${tools === 1 ? "" : "s"}`;
}

/**
 * Whether the tools of a server that runs its plugin's code were read in a sandbox, in a sentence.
 * Nothing when nothing was tried, as in a `check` whose lock holds no such tools. A sandbox that
 * listed no tools is said so, and not as an audit of what the server offers: offline, without an
 * account or the project, some servers list nothing.
 */
export function sandboxLines(entry: Pick<PluginCodeServer, "sandbox">): string[] {
  const sandbox = entry.sandbox;
  if (sandbox === undefined) return [];
  switch (sandbox.state) {
    case "measured":
      return sandbox.tools === 0
        ? ["Started in a sandbox (Docker, no network, the plugin read-only, nothing from this machine), it listed no tools: that is pinned, and says nothing of what it offers with the network, an account or the project."]
        : [`Started in a sandbox (Docker, no network, the plugin read-only, nothing from this machine) to read its tools: ${listed(sandbox.tools)}, pinned like any server's.`];
    case "pinned":
      return [`Its tools (${listed(sandbox.tools)}) are pinned from a sandbox run on these same files, so it was not started again.`];
    case "held":
      return [`Its tools in mcp.lock were read in a sandbox from files of the plugin that have changed since, so they are not compared: ${sandbox.reason ?? "it was not measured again"}.`];
    case "not-measured":
      return [`Not measured in a sandbox: ${sandbox.reason ?? "no reason was given"}.`];
  }
}
