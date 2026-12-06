/**
 * JSON with comments and trailing commas, which VS Code reads its own configuration as (`jsonc`),
 * read without a dependency: the CLI keeps two on purpose.
 *
 * Each comment and each trailing comma becomes spaces, line breaks kept, and the rest is handed to
 * `JSON.parse`, so a position in an error message is still a position in the file. Text inside a
 * string is never touched: `//` in a URL is not a comment. Every pass is one walk over the text.
 */

/** Past the end of the string whose opening quote is at `open`; a string left open runs to the end. */
function pastString(text: string, open: number): number {
  for (let index = open + 1; index < text.length; index += 1) {
    if (text[index] === "\\") index += 1;
    else if (text[index] === '"') return index + 1;
  }
  return text.length;
}

const blank = (text: string): string => text.replace(/[^\r\n]/g, " ");

function withoutComments(text: string): string {
  const parts: string[] = [];
  let kept = 0;
  let index = 0;
  while (index < text.length) {
    if (text[index] === '"') {
      index = pastString(text, index);
      continue;
    }
    let end = -1;
    if (text.startsWith("//", index)) {
      end = index + 2;
      while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end += 1;
    } else if (text.startsWith("/*", index)) {
      const close = text.indexOf("*/", index + 2);
      // Never closed: left as it is, for JSON.parse to say where.
      if (close < 0) break;
      end = close + 2;
    }
    if (end < 0) {
      index += 1;
      continue;
    }
    parts.push(text.slice(kept, index), blank(text.slice(index, end)));
    kept = index = end;
  }
  parts.push(text.slice(kept));
  return parts.join("");
}

function withoutTrailingCommas(text: string): string {
  const parts: string[] = [];
  let kept = 0;
  let index = 0;
  while (index < text.length) {
    if (text[index] === '"') {
      index = pastString(text, index);
      continue;
    }
    if (text[index] === ",") {
      let next = index + 1;
      while (next < text.length && /\s/.test(text[next]!)) next += 1;
      if (text[next] === "]" || text[next] === "}") {
        parts.push(text.slice(kept, index), " ");
        kept = index + 1;
      }
    }
    index += 1;
  }
  parts.push(text.slice(kept));
  return parts.join("");
}

/** `JSON.parse` that also takes comments and trailing commas. Throws as `JSON.parse` does. */
export function parseJsonc(text: string): unknown {
  return JSON.parse(withoutTrailingCommas(withoutComments(text)));
}

/** `JSON.parse` that also takes comments, and nothing else: Gemini CLI strips comments and refuses a trailing comma. */
export function parseJsonWithComments(text: string): unknown {
  return JSON.parse(withoutComments(text));
}

/** A leading byte order mark, which is not JSON, taken off. */
export function withoutBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
