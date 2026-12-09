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

/*
 * An npm tarball is read here and installed by a client with a reader of its own: npm's (node-tar)
 * or Claude Code's. Wherever two tar readers can disagree about which files an archive holds, what
 * they are called or what is in them, the pin would cover something other than what is installed.
 * So this reader accepts only what every one of them reads the same way, and refuses the rest:
 * the plugin cannot be pinned, and the reason says which entry and why.
 */

/** A NUL-terminated name field, or nothing when anything but NULs follows the first NUL, which readers do not agree on. */
function nameField(bytes: Buffer, start: number, length: number): string | undefined {
  const slice = bytes.subarray(start, start + length);
  const nul = slice.indexOf(0);
  if (nul >= 0 && !slice.subarray(nul).every((byte) => byte === 0)) return undefined;
  return cString(bytes, start, length);
}

/** What every refusal starts with, as the end of a sentence about the plugin. */
const UNREAD = "has a tarball whose entries cannot be read the way npm and Claude Code read them";

function refuse(index: number, name: string | undefined, why: string): ArchiveError {
  return new ArchiveError(`${UNREAD}: entry ${index + 1}${name ? ` (${JSON.stringify(name)})` : ""} ${why}`);
}

/**
 * A numeric field in plain octal: optional leading spaces, at least one digit 0-7, then NULs or
 * spaces to the end. Any other form, GNU's base-256 included, is not one: no npm package needs it.
 */
function octal(bytes: Buffer, start: number, length: number): number | undefined {
  const field = bytes.subarray(start, start + length);
  if (((field[0] ?? 0) & 0x80) !== 0) return undefined;
  const match = /^ *([0-7]+)[ \0]*$/.exec(field.toString("latin1"));
  return match ? Number.parseInt(match[1]!, 8) : undefined;
}

/** Whether a header's checksum is the unsigned sum of its bytes, with the checksum field read as spaces. */
function checksumMatches(header: Buffer): boolean {
  const stored = octal(header, 148, 8);
  if (stored === undefined) return false;
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += index >= 148 && index < 156 ? 0x20 : header[index]!;
  return sum === stored;
}

/**
 * pax keys that say nothing about which file an entry is or what it holds, and `size`, which npm
 * writes beside a pax `path` and which is accepted only when it is the header's own. Any other key
 * is refused.
 */
const PAX_KEYS = new Set(["path", "linkpath", "size", "mtime", "atime", "ctime", "uid", "gid", "uname", "gname", "mode", "comment", "charset"]);
const PAX_VENDOR_KEYS = /^(?:SCHILY\.(?:dev|devmajor|devminor|ino|nlink|fflags|acl\..+|xattr\..+)|LIBARCHIVE\.(?:creationtime|xattr\..+))$/;

/** pax extended header records, `<length> <key>=<value>\n` each, or why not. A record that is not exactly that is refused. */
function paxRecords(body: Buffer): Map<string, string> | string {
  const out = new Map<string, string>();
  let at = 0;
  while (at < body.length) {
    const space = body.indexOf(0x20, at);
    const digits = space < 0 ? "" : body.subarray(at, space).toString("latin1");
    if (!/^[1-9][0-9]*$/.test(digits)) return "has a pax header record whose length is not a number";
    const end = at + Number(digits);
    if (end > body.length || body[end - 1] !== 0x0a) return "has a pax header record whose length does not match its text";
    const record = body.subarray(space + 1, end - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals <= 0) return "has a pax header record with no key";
    const key = record.slice(0, equals);
    if (!PAX_KEYS.has(key) && !PAX_VENDOR_KEYS.test(key)) return `has the pax header key ${JSON.stringify(key)}, which changes how the entry is read`;
    out.set(key, record.slice(equals + 1));
    at = end;
  }
  return out;
}

/**
 * A gzipped tarball's entries, with the first path component (npm's `package/`) taken off.
 *
 * Regular files and folders, and the pax and GNU long-name headers that name them. Links, devices,
 * FIFOs, sparse files and every other kind are refused, as Claude Code refuses them, and npm leaves
 * links out. So are: a header whose checksum is wrong; a size or checksum not in plain octal; an
 * entry that runs past the end; an empty block followed by anything but empty blocks; a name
 * starting `./` or `/`; a `prefix` field in a header that is not POSIX ustar; a pax header that
 * sets anything but names and times, or a size other than the header's; two long-name headers of
 * one kind before one entry; and two names for one entry that the clients would not both take the
 * same way.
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
  let index = 0;
  // The names given ahead of the next entry, in the order they came.
  let longName: string | undefined;
  let paxPath: string | undefined;
  let paxSize: string | undefined;
  let paxBeforeLongName = false;
  let pending = false;
  for (; at + 512 <= tar.length; index += 1) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) {
      if (!tar.subarray(at).every((byte) => byte === 0)) throw refuse(index, undefined, "is an empty block with more entries after it");
      if (pending) throw refuse(index, undefined, "is the end of the archive, after a header that names an entry that is not there");
      return entries;
    }
    const field = cString(header, 0, 100);
    if (!checksumMatches(header)) throw refuse(index, field, "has a header whose checksum does not match");
    const size = octal(header, 124, 12);
    if (size === undefined) throw refuse(index, field, "gives its size in a form other than plain octal");
    const bodyStart = at + 512;
    if (bodyStart + size > tar.length) throw refuse(index, field, "runs past the end of the archive");
    const body = tar.subarray(bodyStart, bodyStart + size);
    at = bodyStart + Math.ceil(size / 512) * 512;
    const type = String.fromCharCode(header[156]!);

    if (type === "L") {
      if (longName !== undefined) throw refuse(index, field, "is a second GNU long name for one entry");
      longName = nameField(body, 0, body.length);
      if (longName === undefined) throw refuse(index, field, "has a GNU long name with more text after its end");
      paxBeforeLongName = paxPath !== undefined;
      pending = true;
      continue;
    }
    if (type === "x" || type === "g") {
      const records = paxRecords(body);
      if (typeof records === "string") throw refuse(index, field, records);
      if (type === "g") {
        // A global header names no entry; of its keys, only a size would say anything about content.
        if (records.has("size")) throw refuse(index, field, "is a global pax header that sets a size");
        continue;
      }
      if (paxPath !== undefined || paxSize !== undefined || (pending && longName === undefined)) throw refuse(index, field, "is a second pax header for one entry");
      const path = records.get("path");
      if (path === "") throw refuse(index, field, "has an empty pax path");
      paxPath = path;
      paxSize = records.get("size");
      pending = true;
      continue;
    }

    let name: string;
    if (paxPath !== undefined && longName !== undefined && paxPath !== longName && paxBeforeLongName) {
      throw refuse(index, paxPath, `is named ${JSON.stringify(paxPath)} by a pax header and ${JSON.stringify(longName)} by a GNU long name, which are not read the same way`);
    }
    if (paxPath !== undefined) name = paxPath;
    else if (longName !== undefined) name = longName;
    else {
      const own = nameField(header, 0, 100);
      // A 130-byte prefix when the byte after it is 0, where some writers keep times, and 155 bytes otherwise.
      const prefix = header[475] === 0 ? nameField(header, 345, 130) : nameField(header, 345, 155);
      if (own === undefined || prefix === undefined) throw refuse(index, field, "has a name field with more text after its end");
      const posix = header.subarray(257, 263).toString("latin1") === "ustar\0" && header.subarray(263, 265).toString("latin1") === "00";
      if (prefix !== "" && !posix) throw refuse(index, field, "has a name prefix in a header that is not POSIX ustar, which readers take differently");
      name = prefix !== "" ? `${prefix}/${own}` : own;
    }
    // A pax size is read only when it is the header's own.
    if (paxSize !== undefined && paxSize !== String(size)) throw refuse(index, name, `has a pax size (${JSON.stringify(paxSize)}) that is not its header's (${size})`);
    longName = undefined;
    paxPath = undefined;
    paxSize = undefined;
    paxBeforeLongName = false;
    pending = false;

    if (name.startsWith("./") || name.startsWith("/")) throw refuse(index, name, "has a name starting with ./ or /, which readers take differently");
    if (type === "5") continue;
    if (type !== "0" && type !== "\0" && type !== "7") {
      const kinds: Record<string, string> = { "1": "a hard link", "2": "a symbolic link", "3": "a character device", "4": "a block device", "6": "a FIFO", K: "a GNU long link name", S: "a sparse file" };
      throw refuse(index, name, `is ${kinds[type] ?? `of type ${JSON.stringify(type)}`}, which is not installed as a file`);
    }
    if (name.endsWith("/")) throw refuse(index, name, "is a file whose name ends in /, which some readers take for a folder");
    const path = name.split("/").slice(1).join("/");
    if (path === "") continue;
    const bytes = Buffer.from(body);
    entries.push({ path, kind: "file", size: bytes.length, read: async () => bytes });
    if (entries.length > MAX_PLUGIN_FILES) throw new ArchiveError(`has more than ${MAX_PLUGIN_FILES} files`);
  }
  if (pending) throw refuse(index, undefined, "is the end of the archive, after a header that names an entry that is not there");
  if (!tar.subarray(at).every((byte) => byte === 0)) throw refuse(index, undefined, "is a partial block at the end of the archive");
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
