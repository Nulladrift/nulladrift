/**
 * The entries of an npm tarball and of a zip archive, read in memory and never extracted.
 *
 * Nothing here writes a file, so an entry named `../../.bashrc` cannot land anywhere; it is refused
 * as a path that leaves the plugin when it is hashed (`insidePath`). Sizes are capped before
 * anything is inflated, and inflating is capped again, so an archive that claims to be small and is
 * not is stopped at the cap, not at the end of memory.
 */
import { gunzipSync, inflateRawSync } from "node:zlib";
import { MAX_PLUGIN_BYTES, MAX_PLUGIN_FILES, type TreeEntry } from "./tree";

export class ArchiveError extends Error {}

function cString(bytes: Buffer, start: number, length: number): string {
  const slice = bytes.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul < 0 ? slice : slice.subarray(0, nul)).toString("utf8");
}

function octal(bytes: Buffer, start: number, length: number): number {
  const text = cString(bytes, start, length).trim();
  return text.length === 0 ? 0 : parseInt(text, 8);
}

/** pax extended header records: `<length> <key>=<value>\n`. */
function paxRecords(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let at = 0;
  while (at < body.length) {
    const space = body.indexOf(0x20, at);
    if (space < 0) break;
    const length = Number(body.subarray(at, space).toString("utf8"));
    if (!Number.isFinite(length) || length <= 0) break;
    const record = body.subarray(space + 1, at + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals > 0) out[record.slice(0, equals)] = record.slice(equals + 1);
    at += length;
  }
  return out;
}

/**
 * A gzipped tarball's entries, with the first path component (npm's `package/`) taken off.
 *
 * Regular files, links and nothing else. A hard link is pinned as its target's name, like a symbolic
 * one, since what it points at is another entry that is pinned in its own right.
 */
export function tarballEntries(gzipped: Buffer): TreeEntry[] {
  let tar: Buffer;
  try {
    tar = gunzipSync(gzipped, { maxOutputLength: MAX_PLUGIN_BYTES + 64 * 1024 * 1024 });
  } catch (error) {
    throw new ArchiveError(`is not a gzipped tarball within the size limit (${(error as Error).message})`);
  }
  const entries: TreeEntry[] = [];
  let at = 0;
  let longName: string | undefined;
  let pax: Record<string, string> = {};
  while (at + 512 <= tar.length) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0x30);
    const prefix = cString(header, 345, 155);
    const name = longName ?? pax["path"] ?? (prefix ? `${prefix}/${cString(header, 0, 100)}` : cString(header, 0, 100));
    const linkName = pax["linkpath"] ?? cString(header, 157, 100);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;

    if (type === "L") {
      longName = cString(body, 0, body.length);
      continue;
    }
    if (type === "x") {
      pax = paxRecords(body);
      continue;
    }
    if (type === "g") continue;
    longName = undefined;
    pax = {};

    const path = name.split("/").slice(1).join("/");
    if (path === "") continue;
    if (type === "0" || type === "\0" || type === "7") {
      const bytes = Buffer.from(body);
      entries.push({ path, kind: "file", size: bytes.length, read: async () => bytes });
    } else if (type === "2" || type === "1") {
      entries.push({ path, kind: "symlink", target: linkName });
    }
    if (entries.length > MAX_PLUGIN_FILES) throw new ArchiveError(`has more than ${MAX_PLUGIN_FILES} files`);
  }
  return entries;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/**
 * A zip archive's entries. Stored and deflated entries are read; anything else, an encrypted entry
 * or a ZIP64 archive, is refused rather than skipped, since a plugin pinned without one of its files
 * is not pinned.
 *
 * "The plugin root may be at the top of the zip or one directory down" (Claude Code's reference):
 * when every entry sits under one top-level directory, that directory is taken off.
 */
export function zipEntries(zip: Buffer): TreeEntry[] {
  let end = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 65_535); at -= 1) {
    if (zip.readUInt32LE(at) === EOCD) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new ArchiveError("is not a zip archive");
  const count = zip.readUInt16LE(end + 10);
  const directoryOffset = zip.readUInt32LE(end + 16);
  if (count === 0xffff || directoryOffset === 0xffffffff) throw new ArchiveError("is a ZIP64 archive, which is not read");
  if (count > MAX_PLUGIN_FILES) throw new ArchiveError(`has more than ${MAX_PLUGIN_FILES} files`);

  const raw: Array<{ path: string; kind: "file" | "symlink"; bytes: Buffer }> = [];
  let total = 0;
  let at = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== CENTRAL) throw new ArchiveError("has a damaged central directory");
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const compressed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const external = zip.readUInt32LE(at + 38);
    const localOffset = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    at += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith("/")) continue;
    if ((flags & 0x1) !== 0) throw new ArchiveError(`has an encrypted entry (${name})`);
    total += size;
    if (size > MAX_PLUGIN_BYTES || total > MAX_PLUGIN_BYTES) throw new ArchiveError(`is larger than ${Math.round(MAX_PLUGIN_BYTES / (1024 * 1024))} MB unpacked`);

    if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== LOCAL) throw new ArchiveError(`has a damaged entry (${name})`);
    const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const data = zip.subarray(dataStart, dataStart + compressed);
    let bytes: Buffer;
    if (method === 0) bytes = Buffer.from(data);
    else if (method === 8) {
      try {
        bytes = inflateRawSync(data, { maxOutputLength: Math.max(size, 1) });
      } catch (error) {
        throw new ArchiveError(`has an entry that does not inflate to its stated size (${name}: ${(error as Error).message})`);
      }
    } else throw new ArchiveError(`uses compression method ${method} for ${name}, which is not read`);
    if (bytes.length !== size) throw new ArchiveError(`has an entry whose size is not what it states (${name})`);
    // Unix mode in the high half of the external attributes: a link is S_IFLNK.
    const isLink = ((external >>> 16) & 0o170000) === 0o120000;
    raw.push({ path: name, kind: isLink ? "symlink" : "file", bytes });
  }

  const tops = new Set(raw.map((entry) => entry.path.split("/")[0]));
  const strip = tops.size === 1 && raw.every((entry) => entry.path.includes("/"));
  return raw.map(({ path, kind, bytes }): TreeEntry => {
    const inside = strip ? path.split("/").slice(1).join("/") : path;
    return kind === "symlink" ? { path: inside, kind, target: bytes.toString("utf8") } : { path: inside, kind, size: bytes.length, read: async () => bytes };
  });
}
