/** Small package archives for the tests. */
import { deflateRawSync, gzipSync } from "node:zlib";

/** One tar entry. `change` may edit the header before its checksum is made. */
export function tarEntry(path, content = "", { type = "0", change = () => {} } = {}) {
  const data = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(path, 0, 100);
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write(type, 156);
  header.write("ustar\x0000", 257);
  change(header);
  header.fill(" ", 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

export function tarGz(...entries) {
  return new Uint8Array(gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)])));
}

/** An ordinary package whose only file has this content. */
export function archive(content) {
  return tarGz(tarEntry("pkg/file.txt", content));
}

/** A zip with one file, which its list may name several times. */
export function zip(path, text, { extra = 0, method = 8, comment = "", copies = 1 } = {}) {
  const name = Buffer.from(path);
  const data = method === 8 ? deflateRawSync(text) : Buffer.from(text);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(extra, 30);
  const start = 30 + name.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(copies, 8);
  end.writeUInt16LE(copies, 10);
  end.writeUInt32LE((46 + name.length + extra) * copies, 12);
  end.writeUInt32LE(start, 16);
  end.writeUInt16LE(comment.length, 20);
  const listed = Buffer.concat([central, name, Buffer.alloc(extra)]);
  return new Uint8Array(Buffer.concat([local, name, data, ...Array(copies).fill(listed), end, Buffer.from(comment)]));
}
