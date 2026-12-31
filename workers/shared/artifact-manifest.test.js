import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { manifestProblem } from "./artifact-manifest.js";
import { tarEntry, tarGz, zip } from "../tests/archive.mjs";

const FULL = "@evil.tools.fmt";
const own = `[package]\nname = "${FULL}"\n`;
const other = '[package]\nname = "@acme.net.http"\n';
const FILE = "pkg/.atto.pkg.toml";

async function refused(bytes, why, name = FULL) {
  assert.match((await manifestProblem(bytes, name)) ?? "accepted", why);
}

const ANOTHER = /name of another package/;

test("a package may carry its own name only", async () => {
  assert.equal(await manifestProblem(tarGz(tarEntry("pkg/a.txt", "x")), FULL), null);
  assert.equal(await manifestProblem(tarGz(tarEntry(FILE, own)), FULL), null);
  await refused(tarGz(tarEntry(FILE, other)), ANOTHER);
  await refused(tarGz(tarEntry(FILE, '[package]\nname = "fmt"\n')), ANOTHER);
  // Older two-level packages have a plain name.
  assert.equal(await manifestProblem(tarGz(tarEntry("pkg/.ores.pkg.toml", '[package]\nname = "fmt"\n')), "evil/fmt"), null);
  await refused(tarGz(tarEntry("pkg/.ores.pkg.toml", other)), ANOTHER, "evil/fmt");
  // Only the package root counts; examples below it are other packages.
  assert.equal(await manifestProblem(tarGz(tarEntry("pkg/example/.atto.pkg.toml", other)), FULL), null);
});

test("every way to write the same name is found", async () => {
  for (const text of [
    'package.name = "@acme.net.http"',
    '["package"]\n"name" = "@acme.net.http"',
    '[package]\nname = "\\u0040acme.net.http"',
    '[project]\nname = "@acme.net.http"',
    'x = """\n[package]\nname = "@evil.tools.fmt"\n"""\n[package]\nname = "@acme.net.http"',
  ]) await refused(tarGz(tarEntry(FILE, text)), ANOTHER);
  await refused(tarGz(tarEntry(FILE, "[package")), /not valid TOML/);
});

test("every way to write the same path is found", async () => {
  for (const path of ["pkg/./.atto.pkg.toml", "pkg//.atto.pkg.toml", "PKG/.Atto.Pkg.TOML", "pkg\\.atto.pkg.toml"]) {
    await refused(tarGz(tarEntry(path, other)), ANOTHER);
  }
  // A second copy later in the archive, also after an empty block.
  await refused(tarGz(tarEntry(FILE, own), tarEntry(FILE, other)), /more than one/);
  await refused(tarGz(tarEntry(FILE, own), Buffer.alloc(512), tarEntry(FILE, other)), /more than one/)
  await refused(tarGz(tarEntry(FILE, own), tarEntry("pkg/.ores.pkg.toml", own)), /more than one/);
  // Long names, in the GNU and the pax form, and the POSIX prefix.
  await refused(tarGz(tarEntry("long", `${FILE}\0`, { type: "L" }), tarEntry("pkg/a.txt", other)), ANOTHER);
  await refused(tarGz(tarEntry("pax", `27 path=${FILE}\n`, { type: "x" }), tarEntry("pkg/a.txt", other)), ANOTHER);
  const prefix = (header) => header.write("pkg", 345);
  await refused(tarGz(tarEntry(".atto.pkg.toml", other, { change: prefix })), ANOTHER);
});

test("an archive that can be read in two ways is refused", async () => {
  for (const type of ["1", "2", "g", "S", "7"]) await refused(tarGz(tarEntry(FILE, own, { type })), /something other/);
  await refused(tarGz(tarEntry("pax", "12 size=999\n", { type: "x" }), tarEntry(FILE, own)), /unclear/);
  await refused(tarGz(tarEntry(FILE, own, { change: (header) => header.write("99", 263) })), /unclear/);
  await refused(tarGz(tarEntry(FILE, own, { change: (header) => header.writeUInt8(0x80, 124) })), /clear size/);
  await refused(new Uint8Array(gzipSync(tarEntry(FILE, own).subarray(0, 600))), /cut off/);
  await refused(new Uint8Array([1]), /cannot be read/);
  // An installer stops after the first gzip part.
  const twice = Buffer.concat([tarGz(tarEntry(FILE, other)), tarGz(tarEntry("pkg/a.txt"))]);
  await refused(new Uint8Array(twice), /./);
});

const record = (key, value) => {
  const rest = Buffer.byteLength(` ${key}=${value}\n`);
  let length = rest + 1;
  while (String(length).length + rest !== length) length = String(length).length + rest;
  return `${length} ${key}=${value}\n`;
};

test("a pax header that installers could split differently is refused", async () => {
  const path = record("path", FILE);
  for (const header of [
    record("comment", `x\n${path.trimEnd()}`),
    record("path", `pkg/a.txt\n\n${path.trimEnd()}`),
    record("mtime", `1\n${path.trimEnd()}`),
    `\n${path}`,
    record("\ufeffpath", FILE),
    record("path", `${FILE}\0`),
    record("path", `${FILE}\r`),
    path + path,
    path.trimEnd(),
    record("path", ""),
    `99 path=${FILE}\n`,
  ]) await refused(tarGz(tarEntry("pax", header, { type: "x" }), tarEntry("pkg/a.txt", other)), /unclear/);
  const long = `pkg/${"é".repeat(120)}`;
  const fine = record("mtime", "1.5") + record("path", long);
  assert.equal(await manifestProblem(tarGz(tarEntry("pax", fine, { type: "x" }), tarEntry("pkg/a.txt", other)), FULL), null);
});

test("an archive that unpacks to too much is refused", async () => {
  const large = tarEntry("pkg/a.bin", Buffer.alloc(300 * 1024 * 1024));
  await refused(tarGz(large, large), /512 MiB/);
  await refused(tarGz(tarEntry(FILE, Buffer.alloc(1024 * 1024 + 1, "#"))), /larger than 1 MiB/);
  await refused(zip(FILE, Buffer.alloc(1024 * 1024 + 1, "#")), /larger than 1 MiB/);
});

test("zip archives are checked too", async () => {
  for (const method of [0, 8]) {
    assert.equal(await manifestProblem(zip(FILE, own, { method }), FULL), null);
    await refused(zip(FILE, other, { method }), ANOTHER);
  }
  await refused(zip(FILE, own, { copies: 2 }), /more than one/);
  await refused(zip("pkg/a.txt", own, { extra: 9 }), /plain zip/);
  await refused(zip("pkg/a.txt", own, { comment: "hello" }), /plain zip/);
});
