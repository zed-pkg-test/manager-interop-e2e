import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { crawlModules } from "./crawl-modules.mjs";

const here = new URL("./", import.meta.url);
const sourceUrl = new URL("edge-publish.test.mjs", here);
const generatedUrl = new URL(".edge-publish.generated.test.mjs", here);
const source = readFileSync(sourceUrl, "utf8");

function moduleBlock(paths) {
  const rows = paths.map((path) => `            ${JSON.stringify(path)},`).join("\n");
  return `          modules: [\n${rows}\n          ].map((path) => ({ type: "ESModule", path: \`\${root}\${path}\` })),\n          modulesRoot: root,`;
}

const registryModules = `          modules: [
            "registry-proxy/src/index.js",
            "shared/github-fallback.js",
            "shared/native-public.js",
            "shared/edge-publish.js",
            "shared/ghcr.js",
            "shared/public-visibility.js",
          ].map((path) => ({ type: "ESModule", path: \`\${root}\${path}\` })),
          modulesRoot: root,`;

const cdnModules = `          modules: [
            "cdn-proxy/src/index.js",
            "shared/github-fallback.js",
            "shared/native-public.js",
            "shared/public-visibility.js",
          ].map((path) => ({ type: "ESModule", path: \`\${root}\${path}\` })),
          modulesRoot: root,`;

if (!source.includes(registryModules) || !source.includes(cdnModules)) {
  throw new Error("edge-publish Miniflare harness shape drifted; update the module crawler explicitly");
}

const registryGraph = moduleBlock(crawlModules("registry-proxy/src/index.js"));
const cdnGraph = moduleBlock(crawlModules("cdn-proxy/src/index.js"));
const generated = source.replace(registryModules, registryGraph).replace(cdnModules, cdnGraph);

if (generated.includes(registryModules) || generated.includes(cdnModules)) {
  throw new Error("edge-publish Miniflare module-list replacement was incomplete");
}

writeFileSync(generatedUrl, generated, { encoding: "utf8", mode: 0o600 });
try {
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=tap",
      fileURLToPath(generatedUrl),
      fileURLToPath(new URL("origin-websocket.test.mjs", here)),
      fileURLToPath(new URL("accounts.test.mjs", here)),
      fileURLToPath(new URL("org-transfers.test.mjs", here)),
      fileURLToPath(new URL("registry-backup.test.mjs", here)),
      fileURLToPath(new URL("public-fallback.test.mjs", here)),
    ],
    { stdio: "inherit", timeout: 60_000, killSignal: "SIGKILL" },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  try {
    unlinkSync(generatedUrl);
  } catch {}
}
