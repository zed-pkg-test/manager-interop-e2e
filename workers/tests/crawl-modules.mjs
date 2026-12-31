import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const workersRoot = fileURLToPath(new URL("../", import.meta.url));

function normalize(path) {
  return path.replaceAll("\\", "/");
}

/** Every module an entry point reaches, as paths below `workers/`. */
export function crawlModules(entrypoint) {
  const ordered = [];
  const seen = new Set();

  function visit(modulePath) {
    const normalized = normalize(modulePath);
    if (seen.has(normalized)) return;
    if (normalized.startsWith("../") || normalized.startsWith("/")) {
      throw new Error(`module escaped workers root: ${normalized}`);
    }

    seen.add(normalized);
    ordered.push(normalized);

    const absolute = resolve(workersRoot, normalized);
    const text = readFileSync(absolute, "utf8");
    const specifiers = new Set();

    for (const regex of [
      /\b(?:import|export)\s+(?:[^"'\`]*?\s+from\s+)?["'](\.[^"']+)["']/g,
      /\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g,
    ]) {
      for (const match of text.matchAll(regex)) specifiers.add(match[1]);
    }

    for (const specifier of specifiers) {
      const child = normalize(relative(workersRoot, resolve(dirname(absolute), specifier)));
      visit(child);
    }
  }

  visit(entrypoint);
  return ordered;
}
