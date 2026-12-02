/**
 * Reading `.env` files the way the program that loads them does.
 *
 * Two programs load one for a server, and they disagree. Node's `--env-file` is read by Node's own
 * parser (`src/node_dotenv.cc`), which lets a quoted value run over several lines. VS Code's
 * `envFile` is read by VS Code's (`src/vs/base/common/envfile.ts`), which reads one line at a time.
 * This used one reader of its own for both, and it agreed with neither: `API_KEY="abc" # staging`
 * left its value open until some later line ended in a quote, so the lines between were swallowed.
 * A `NODE_OPTIONS=--import ./evil.mjs` among them was a variable Node set and `check` never saw,
 * and it printed "1 server(s) match" while Node preloaded the file. A reader that differs from the
 * program in either direction hides a line from one of them, so each is a port of the program's own,
 * quirks included, and the tests compare the Node one with Node.
 */
import { readRegularFile, type Unreadable } from "../lock/files";

/** What a file sets, in the order the program sets it. A Map, so a name like `__proto__` is a name. */
export type EnvFile = Map<string, string>;

/** Node's `trim_spaces`: spaces, tabs and newlines, and nothing else. */
function trimSpaces(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && (text[start] === " " || text[start] === "\t" || text[start] === "\n")) start += 1;
  while (end > start && (text[end - 1] === " " || text[end - 1] === "\t" || text[end - 1] === "\n")) end -= 1;
  return text.slice(start, end);
}

/** After a closing quote, the rest of its line is ignored: the next line, or nothing. */
function nextLine(content: string, from: number): string {
  const newline = content.indexOf("\n", from);
  return newline < 0 ? "" : content.slice(newline + 1);
}

/**
 * Node's `Dotenv::ParseContent` (Node 22.21, 24 and 26 alike), line for line.
 *
 * What it does that a careful reader would not: every `\r` goes, not only those before a `\n`; a
 * quote closes at the next quote of its kind wherever that is, so any quoted value can span lines;
 * text after a closing quote is dropped up to the end of its line, so an inline comment there is
 * ignored; an unclosed quote is kept as part of a one-line value; `#` ends an unquoted value
 * wherever it stands; and `KEY= ` with a trailing space takes the next line as its value.
 */
export function parseNodeEnv(input: string): EnvFile {
  const store: EnvFile = new Map();
  let content = trimSpaces(input.replace(/\r/g, ""));

  while (content.length > 0) {
    if (content[0] === "\n" || content[0] === "#") {
      content = nextLine(content, 0);
      continue;
    }

    const equals = content.indexOf("=");
    const newline = content.indexOf("\n");
    if (equals < 0 || (newline >= 0 && newline < equals)) {
      if (newline < 0) break;
      content = trimSpaces(content.slice(newline + 1));
      continue;
    }

    let key = trimSpaces(content.slice(0, equals));
    content = content.slice(equals + 1);
    if (content.length === 0 || content[0] === "\n") {
      store.set(key, "");
      continue;
    }
    content = trimSpaces(content);
    if (key.length === 0) continue;
    if (key.startsWith("export ")) key = trimSpaces(key.slice(7));
    if (content.length === 0) {
      store.set(key, "");
      break;
    }

    const quote = content[0];
    if (quote === '"') {
      const closing = content.indexOf('"', 1);
      if (closing >= 0) {
        // Only a double-quoted value has `\n` turned into a line break.
        store.set(key, content.slice(1, closing).replaceAll("\\n", "\n"));
        content = nextLine(content, closing + 1);
        continue;
      }
    }
    if (quote === "'" || quote === '"' || quote === "`") {
      const closing = content.indexOf(quote, 1);
      if (closing >= 0) {
        store.set(key, content.slice(1, closing));
        content = nextLine(content, closing + 1);
        continue;
      }
      const end = content.indexOf("\n");
      if (end < 0) {
        store.set(key, content);
        break;
      }
      store.set(key, content.slice(0, end));
      content = content.slice(end + 1);
    } else {
      const end = content.indexOf("\n");
      const line = end < 0 ? content : content.slice(0, end);
      const hash = line.indexOf("#");
      store.set(key, trimSpaces(hash < 0 ? line : line.slice(0, hash)));
      content = end < 0 ? "" : content.slice(end + 1);
    }
    content = trimSpaces(content);
  }
  return store;
}

/** The first character outside quotes that `test` accepts, as VS Code's `findIndexOutsideQuotes` finds it. */
function indexOutsideQuotes(text: string, test: (character: string) => boolean): number {
  let quote = "";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (quote !== "") {
      if (character === quote && text[index - 1] !== "\\") quote = "";
    } else if (character === '"' || character === "'" || character === "`") {
      quote = character;
    } else if (test(character)) {
      return index;
    }
  }
  return -1;
}

/**
 * VS Code's `parseEnvFile`, line for line: one line at a time, `=` or `:` between the name and the
 * value, `#` outside quotes starting a comment, and only `\n` and `\r` expanded in double quotes.
 * A value never spans lines, so a quote left open on one line hides nothing on the next.
 */
export function parseVsCodeEnv(input: string): EnvFile {
  const store: EnvFile = new Map();
  for (const raw of input.replace(/\r\n?/g, "\n").split("\n")) {
    let line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const separator = indexOutsideQuotes(line, (character) => character === "=" || character === ":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    const comment = indexOutsideQuotes(value, (character) => character === "#");
    if (comment >= 0) value = value.slice(0, comment).trim();
    if (value.length >= 2) {
      const first = value[0];
      if ((first === '"' || first === "'" || first === "`") && value[value.length - 1] === first) {
        value = value.slice(1, -1);
        if (first === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
      }
    }
    if (key) store.set(key, value);
  }
  return store;
}

/**
 * A file given to Node with `--env-file`, as Node reads it, or why it could not be read. Bounded,
 * and a regular file only: the path is the config's, and a FIFO there held the audit forever.
 */
export async function readNodeEnvFile(path: string): Promise<EnvFile | Unreadable> {
  const text = await readRegularFile(path);
  return typeof text === "string" ? parseNodeEnv(text) : text;
}

/** A file named by a config's `envFile`, as VS Code reads it, or why it could not be read. */
export async function readVsCodeEnvFile(path: string): Promise<EnvFile | Unreadable> {
  const text = await readRegularFile(path);
  return typeof text === "string" ? parseVsCodeEnv(text) : text;
}
