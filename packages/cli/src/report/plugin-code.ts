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
