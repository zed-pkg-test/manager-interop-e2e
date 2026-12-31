import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";

import { crawlModules } from "./crawl-modules.mjs";

// Node's fetch accepts `redirect: "error"` and workerd throws on it, so only
// workerd can show that the public fallbacks work at all.

const root = fileURLToPath(new URL("../", import.meta.url));

async function get(t, path, outboundService) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "registry",
          modules: crawlModules("registry-proxy/src/index.js").map((module) => ({
            type: "ESModule",
            path: `${root}${module}`,
          })),
          modulesRoot: root,
          compatibilityDate: "2026-08-28",
          compatibilityFlags: ["nodejs_compat"],
          bindings: { ORIGIN_URL: "https://origin.test" },
          outboundService,
        },
      ],
    }),
  );
  t.after(() => mf.dispose());
  return mf.dispatchFetch(`https://registry.zpkg.net${path}`);
}

const npmPackage = {
  name: "left-pad",
  "dist-tags": { latest: "1.3.0" },
  versions: { "1.3.0": { name: "left-pad", version: "1.3.0" } },
};

test("npm answers while the origin is down", async (t) => {
  const response = await get(t, "/v1/packages/npm/left-pad", (request) =>
    new URL(request.url).hostname === "registry.npmjs.org"
      ? Response.json(npmPackage)
      : new Response("down", { status: 503 }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).versions, ["1.3.0"]);
});

test("a redirect from a public registry is refused, not followed", async (t) => {
  const seen = [];
  const response = await get(t, "/v1/packages/npm/left-pad", (request) => {
    const { hostname } = new URL(request.url);
    seen.push(hostname);
    if (hostname === "registry.npmjs.org") {
      return new Response(null, { status: 302, headers: { location: "https://evil.test/" } });
    }
    return hostname === "evil.test" ? Response.json(npmPackage) : new Response("down", { status: 503 });
  });
  assert.equal(response.status, 503);
  assert.ok(!seen.includes("evil.test"));
});

const commit = "e9ceb573687c3d28516c9e3714caca84db64a766";
const megabyte = new Uint8Array(1024 * 1024).fill(7);

function moduleArchive(t, body) {
  const name = `z1_${Buffer.from("hashicorp/consul/aws").toString("base64url")}`;
  return get(t, `/v1/packages/terraform/${name}/versions/0.1.0`, (request) => {
    const { hostname, pathname } = new URL(request.url);
    if (pathname === "/v1/modules/hashicorp/consul/aws") {
      return Response.json({ namespace: "hashicorp", name: "consul", provider: "aws" });
    }
    if (hostname === "registry.terraform.io") {
      return new Response(null, {
        status: 204,
        headers: { "x-terraform-get": `git::https://github.com/hashicorp/terraform-aws-consul?ref=${commit}` },
      });
    }
    return hostname === "codeload.github.com" ? new Response(body()) : new Response("down", { status: 503 });
  });
}

function megabytes(count) {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent === count) return controller.close();
      sent += 1;
      controller.enqueue(megabyte);
    },
  });
}

test("an archive without a length is counted and hashed", async (t) => {
  const response = await moduleArchive(t, () => megabytes(3));
  assert.equal(response.status, 200);
  const { size, sha256 } = await response.json();
  assert.equal(size, 3 * megabyte.length);
  assert.equal(sha256, createHash("sha256").update(megabyte).update(megabyte).update(megabyte).digest("hex"));
});

test("an archive that is empty or too large is refused", async (t) => {
  assert.equal((await moduleArchive(t, () => megabytes(0))).status, 503);
  assert.equal((await moduleArchive(t, () => megabytes(33))).status, 503);
});
