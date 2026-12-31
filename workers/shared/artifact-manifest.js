/**
 * Which name does a package archive give itself?
 *
 * The Atto compilers take a package's name from the Atto manifest inside it,
 * while everything else takes it from the registry. An archive whose manifest
 * has another name would pass for that other package, so it is refused.
 *
 * The archive is read as strictly as the installers read it: anything that
 * they and this file could understand differently is refused as well.
 */
import { Readable } from "node:stream";
import { createGunzip, inflateRawSync } from "node:zlib";

import { parse } from "../node_modules/smol-toml/dist/index.js";

const MANIFESTS = new Set(["pkg/.atto.pkg.toml", "pkg/.ores.pkg.toml"]);
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const BLOCK = 512;
const SLICE = 64 * 1024;
/** Times and a long path. Others would only be a chance to be misread. */
const PAX_KEYS = new Set(["path", "mtime", "atime", "ctime"]);

const SECOND = "the archive has more than one Atto manifest at its root";

class Refused extends Error {}

/** Null when the archive may be published as this package, or what is wrong. */
export async function manifestProblem(bytes, fullName) {
  try {
    // Installers go by the first bytes and not by the declared format.
    const zip = bytes[0] === 0x50 && bytes[1] === 0x4b;
    const texts = zip ? zipManifests(bytes) : await tarManifests(bytes);
    for (const text of texts) checkName(text, fullName);
    return null;
  } catch (error) {
    return error instanceof Refused ? error.message : "the archive cannot be read";
  }
}

function checkName(bytes, fullName) {
  let document;
  try {
    document = parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new Refused("the Atto manifest in the archive is not valid TOML");
  }
  for (const table of ["package", "project"]) {
    const name = document[table]?.name;
    if (name === undefined) continue;
    // Older two-level packages have a plain name there.
    const plain = typeof name === "string" && /^[^@./'"]+$/.test(name) && !fullName.startsWith("@");
    if (name !== fullName && !plain) {
      throw new Refused("the Atto manifest in the archive has the name of another package");
    }
  }
}

/** The path as an installer on any system sees it, in lower case. */
function isManifest(path) {
  const parts = path.split(/[/\\]/).filter((part) => part !== "" && part !== ".");
  return MANIFESTS.has(parts.join("/").toUpperCase().toLowerCase());
}

/**
 * The unpacked bytes, piece by piece. A DecompressionStream would unpack all of
 * its input at once, whether or not anybody has read what came before.
 */
function unpacked(bytes) {
  function* slices() {
    for (let at = 0; at < bytes.byteLength; at += SLICE) yield bytes.subarray(at, at + SLICE);
  }
  const source = Readable.from(slices());
  const gunzip = createGunzip();
  source.on("error", (error) => gunzip.destroy(error));
  gunzip.on("close", () => source.destroy());
  return source.pipe(gunzip);
}

async function tarManifests(bytes) {
  const reader = new Blocks(unpacked(bytes));
  const found = [];
  let longName = null;
  try {
    for (let entries = 0; ; ) {
      const header = await reader.take(BLOCK);
      if (header === null) break;
      if (header.every((byte) => byte === 0)) continue;
      entries += 1;
      if (entries > MAX_ENTRIES) throw new Refused("the archive has too many files");
      const size = tarSize(header);
      const type = String.fromCharCode(header[156]);
      const padded = Math.ceil(size / BLOCK) * BLOCK;
      if (type === "L" || type === "x") {
        if (size > MAX_MANIFEST_BYTES) throw new Refused("the archive has a file name that is too long");
        const data = await reader.exactly(padded);
        const name = type === "L" ? cString(data.subarray(0, size)) : paxPath(data.subarray(0, size));
        if (name !== null) {
          if (longName !== null) throw new Refused("the archive names one file twice");
          longName = name;
        }
        continue;
      }
      if (!["0", "\0", "5"].includes(type)) {
        throw new Refused("the archive has something other than files and folders");
      }
      const path = longName ?? tarPath(header);
      longName = null;
      if (type !== "5" && isManifest(path)) {
        if (found.length > 0) throw new Refused(SECOND);
        if (size > MAX_MANIFEST_BYTES) throw new Refused("the Atto manifest is larger than 1 MiB");
        found.push((await reader.exactly(padded)).slice(0, size));
      } else {
        await reader.skip(padded);
      }
    }
  } finally {
    reader.cancel();
  }
  return found;
}

function tarSize(header) {
  const text = cString(header.subarray(124, 136)).trim();
  if (!/^[0-7]{1,12}$/.test(text)) throw new Refused("the archive has a file without a clear size");
  return Number.parseInt(text, 8);
}

function tarPath(header) {
  const name = cString(header.subarray(0, 100));
  // Only the POSIX format has a prefix; GNU keeps other things there.
  const posix = cString(header.subarray(257, 263)) === "ustar" && header[262] === 0;
  if (posix && (header[263] !== 0x30 || header[264] !== 0x30)) {
    throw new Refused("the archive has an unclear file header");
  }
  const prefix = posix ? cString(header.subarray(345, 500)) : "";
  return prefix === "" ? name : `${prefix}/${name}`;
}

/**
 * The path in a pax header. Some readers go by the stated length of a record
 * and others by its line end, so a record must mean the same to both.
 */
function paxPath(data) {
  const unclear = () => new Refused("the archive has an unclear file header");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw unclear();
  }
  if (!text.endsWith("\n") || text.includes("\0") || text.includes("\r")) throw unclear();
  const found = new Map();
  for (const line of text.slice(0, -1).split("\n")) {
    const record = /^([1-9][0-9]{0,6}) ([a-z]+)=(.+)$/.exec(line);
    if (!record || Number(record[1]) !== new TextEncoder().encode(line).byteLength + 1) throw unclear();
    if (!PAX_KEYS.has(record[2]) || found.has(record[2])) throw unclear();
    found.set(record[2], record[3]);
  }
  return found.get("path") ?? null;
}

function cString(bytes) {
  const end = bytes.indexOf(0);
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(end < 0 ? bytes : bytes.subarray(0, end));
}

/** Reads a stream in pieces of a given size, and never past the limit. */
class Blocks {
  constructor(source) {
    this.source = source;
    this.pieces = source[Symbol.asyncIterator]();
    this.chunk = new Uint8Array(0);
    this.total = 0;
  }

  async more() {
    const { done, value } = await this.pieces.next();
    if (done) return false;
    this.total += value.byteLength;
    if (this.total > MAX_UNPACKED_BYTES) throw new Refused("the archive unpacks to more than 512 MiB");
    this.chunk = value;
    return true;
  }

  /** The next `size` bytes, or null at the end of the stream. */
  async take(size) {
    if (this.chunk.byteLength >= size) {
      const piece = this.chunk.subarray(0, size);
      this.chunk = this.chunk.subarray(size);
      return piece;
    }
    const piece = new Uint8Array(size);
    let filled = 0;
    while (filled < size) {
      if (this.chunk.byteLength === 0 && !(await this.more())) {
        if (filled === 0) return null;
        throw new Refused("the archive is cut off");
      }
      const part = this.chunk.subarray(0, size - filled);
      piece.set(part, filled);
      filled += part.byteLength;
      this.chunk = this.chunk.subarray(part.byteLength);
    }
    return piece;
  }

  async exactly(size) {
    if (size === 0) return new Uint8Array(0);
    const piece = await this.take(size);
    if (piece === null) throw new Refused("the archive is cut off");
    return piece;
  }

  async skip(size) {
    while (size > 0) {
      if (this.chunk.byteLength === 0 && !(await this.more())) throw new Refused("the archive is cut off");
      const part = Math.min(size, this.chunk.byteLength);
      this.chunk = this.chunk.subarray(part);
      size -= part;
    }
  }

  cancel() {
    this.source.on("error", () => {});
    this.source.destroy();
  }
}

/**
 * Only the plain form that `zed` writes: one list of files at the very end,
 * and no comment, second list or 64-bit part that could hide another.
 */
function zipManifests(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.byteLength - 22;
  const unclear = () => new Refused("the archive is not a plain zip file");
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50 || view.getUint16(end + 20, true) !== 0) throw unclear();
  const count = view.getUint16(end + 10, true);
  const start = view.getUint32(end + 16, true);
  if (view.getUint32(end + 4, true) !== 0 || view.getUint16(end + 8, true) !== count) throw unclear();
  if (count === 0xffff || start + view.getUint32(end + 12, true) !== end) throw unclear();

  const found = [];
  let at = start;
  for (let entry = 0; entry < count; entry += 1) {
    if (at + 46 > end || view.getUint32(at, true) !== 0x02014b50) throw unclear();
    const method = view.getUint16(at + 10, true);
    const packed = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const next = at + 46 + nameLength + extraLength + view.getUint16(at + 32, true);
    if (next > end) throw unclear();
    // The extra part can hold a second file name.
    if (extraLength !== 0) throw unclear();
    const path = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(at + 46, at + 46 + nameLength));
    if (path.includes("\0")) throw unclear();
    if (isManifest(path)) {
      if (found.length > 0) throw new Refused(SECOND);
      const local = view.getUint32(at + 42, true);
      if (local + 30 > start || view.getUint32(local, true) !== 0x04034b50) throw unclear();
      const from = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      if (from + packed > start) throw unclear();
      found.push(zipEntry(bytes.subarray(from, from + packed), method));
    }
    at = next;
  }
  if (at !== end) throw unclear();
  return found;
}

function zipEntry(data, method) {
  const tooLarge = "the Atto manifest is larger than 1 MiB";
  if (method === 0) {
    if (data.byteLength > MAX_MANIFEST_BYTES) throw new Refused(tooLarge);
    return data;
  }
  if (method !== 8) throw new Refused("the archive is packed in an unknown way");
  try {
    return new Uint8Array(inflateRawSync(data, { maxOutputLength: MAX_MANIFEST_BYTES }));
  } catch (error) {
    throw error?.code === "ERR_BUFFER_TOO_LARGE" ? new Refused(tooLarge) : error;
  }
}
