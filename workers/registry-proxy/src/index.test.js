import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, test } from "node:test";

import worker from "./index.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function request(path, init = {}) {
  return new Request(`https://registry.zpkg.net${path}`, init);
}

test("unknown and browser-account routes are denied without origin I/O", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("must not fetch");
  };
  for (const path of ["/v1/account/me", "/v1/me", "/api/v1/auth/config", "/admin"]) {
    const response = await worker.fetch(request(path), { ORIGIN_URL: "https://api.zpkg.net" });
    assert.equal(response.status, 404, path);
  }
  assert.equal(calls, 0);
});

test("invalid methods are denied without origin I/O", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("must not fetch");
  };
  const response = await worker.fetch(request("/v1/packages/npm/lodash", { method: "DELETE" }), {
    ORIGIN_URL: "https://api.zpkg.net",
  });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, HEAD, OPTIONS");
  assert.equal(calls, 0);
});

test("valid writes preserve the request body and target only api.zpkg.net", async () => {
  const seen = [];
  globalThis.fetch = async (input) => {
    const forwarded = input instanceof Request ? input : new Request(input);
    seen.push({
      url: forwarded.url,
      method: forwarded.method,
      body: await forwarded.text(),
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  };
  const response = await worker.fetch(
    request("/v1/packages/acme/http-kit/versions/1.0.0", {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: "artifact-bytes",
    }),
    { ORIGIN_URL: "https://api.zpkg.net" },
  );
  assert.equal(response.status, 201);
  assert.deepEqual(seen, [
    {
      url: "https://api.zpkg.net/v1/packages/acme/http-kit/versions/1.0.0",
      method: "PUT",
      body: "artifact-bytes",
    },
  ]);
});

test("npm fallback is anonymous and follows a failed origin only", async () => {
  const seen = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(input instanceof Request ? input.headers : init.headers);
    seen.push({ url, authorization: headers.get("authorization") });
    if (url.startsWith("https://api.zpkg.net/")) return new Response(null, { status: 503 });
    if (url === "https://registry.npmjs.org/lodash") {
      return new Response(
        JSON.stringify({
          name: "lodash",
          versions: { "4.17.21": {} },
          description: "utility library",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const response = await worker.fetch(request("/v1/packages/npm/lodash"), {
    ORIGIN_URL: "https://api.zpkg.net",
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-zed-source"), "native-npm");
  assert.ok(seen.every((call) => call.authorization === null));
  assert.deepEqual(
    seen.map((call) => call.url),
    ["https://api.zpkg.net/v1/packages/npm/lodash", "https://registry.npmjs.org/lodash"],
  );
});

test("npm version fallback computes the transport sha256 and exact compressed size", async () => {
  const artifact = new TextEncoder().encode("canonical-npm-tarball");
  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://api.zpkg.net/")) return new Response(null, { status: 503 });
    if (url === "https://registry.npmjs.org/lodash/4.17.21") {
      return new Response(
        JSON.stringify({
          name: "lodash",
          version: "4.17.21",
          dist: {
            tarball: "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
            integrity: "sha512-not-used-as-a-sha256",
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz") {
      return new Response(artifact, {
        headers: {
          "content-type": "application/gzip",
          "content-length": String(artifact.byteLength),
        },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const response = await worker.fetch(request("/v1/packages/npm/lodash/versions/4.17.21"), {
    ORIGIN_URL: "https://api.zpkg.net",
  });
  assert.equal(response.status, 200);
  const metadata = await response.json();
  assert.equal(metadata.size, artifact.byteLength);
  assert.match(metadata.sha256, /^[a-f0-9]{64}$/);
  assert.equal(metadata.download_url, "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz");
});

test("registry Wrangler config binds the audited CDN Worker directly", async () => {
  const config = await readFile(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.match(config, /workers_dev\s*=\s*false/);
  assert.match(config, /\[\[services\]\][\s\S]*binding\s*=\s*"CDN"/);
  assert.match(config, /service\s*=\s*"zpkg-cdn"/);
  assert.match(config, /pattern\s*=\s*"registry\.zpkg\.net\/\*"/);
});

test("a copy at the edge answers in an outage, and never after the registry says 404", async () => {
  const document = JSON.stringify({ org: "acme", name: "tool", version: "1.0.0" });
  const ARTIFACTS = {
    get: async () => ({
      size: document.length,
      customMetadata: { visibility: "public" },
      body: new Response(document).body,
    }),
  };
  for (const [origin, expected, source] of [[503, 200, "edge-r2"], [404, 404, "origin"]]) {
    globalThis.fetch = async () => new Response("{}", { status: origin });
    const response = await worker.fetch(request("/v1/packages/acme/tool/versions/1.0.0"), {
      ORIGIN_URL: "https://api.zpkg.net",
      ARTIFACTS,
    });
    assert.equal(response.status, expected);
    assert.equal(response.headers.get("x-zed-source"), source);
  }
});

test("a copy at the edge never answers for a package of another registry", async () => {
  const ARTIFACTS = {
    get: async () => assert.fail("read the bucket"),
    head: async () => assert.fail("read the bucket"),
    list: async () => assert.fail("read the bucket"),
  };
  globalThis.fetch = async () => new Response("{}", { status: 503 });
  for (const org of ["npm", "terraform", "cran", "conda-forge", "conda_forge"]) {
    for (const REGISTRY_BACKEND of [undefined, "edge"]) {
      const response = await worker.fetch(request(`/v1/packages/${org}/data.table/versions/1.0.0`), {
        ORIGIN_URL: "",
        REGISTRY_BACKEND,
        ARTIFACTS,
      });
      assert.notEqual(response.status, 200, org);
    }
  }
});

test("while the Workers are the backend, a file by hash comes from the CDN alone", async () => {
  const sha256 = "a".repeat(64);
  globalThis.fetch = async (input) => assert.fail(`asked ${input.url || input}`);
  const ask = (CDN) =>
    worker.fetch(request(`/v1/artifacts/${sha256}`), { ORIGIN_URL: "https://api.zpkg.net", REGISTRY_BACKEND: "edge", CDN });
  const stored = { fetch: async ({ url }) => new Response("bytes", { status: url.endsWith(".zip") ? 200 : 404 }) };
  const found = await ask(stored);
  assert.deepEqual([found.status, await found.text()], [200, "bytes"]);
  assert.equal((await ask({ fetch: async () => new Response(null, { status: 404 }) })).status, 404);
  assert.equal((await ask({ fetch: async () => { throw new Error("down"); } })).status, 503);
  assert.equal((await ask(undefined)).status, 503, "not knowing is not the same as missing");
});

test("a GitHub repository with the same name never answers for a package", async () => {
  for (const status of [404, 503]) {
    for (const path of ["/v1/packages/acme/tool", "/v1/packages/acme/tool/versions/1.0.0"]) {
      const seen = [];
      globalThis.fetch = async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        seen.push(url);
        return new Response("{}", { status });
      };
      const response = await worker.fetch(request(path), {
        ORIGIN_URL: "https://api.zpkg.net",
        CDN: { fetch: async (input) => assert.fail(`asked the CDN for ${input.url || input}`) },
      });
      assert.equal(response.status, status);
      assert.deepEqual(seen, [`https://api.zpkg.net${path}`]);
    }
  }
});
