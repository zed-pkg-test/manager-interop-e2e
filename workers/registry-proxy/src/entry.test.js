import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import worker from "./entry.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function request(path, init = {}) {
  return new Request(`https://registry.zpkg.net${path}`, init);
}

test("every registry response identifies the Cloudflare edge boundary", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("denied routes must not perform I/O");
  };

  const response = await worker.fetch(request("/v1/account/me"), {
    ORIGIN_URL: "https://api.zpkg.net",
  });

  assert.equal(response.status, 404);
  assert.equal(response.headers.get("x-zed-edge"), "registry");
  assert.equal(calls, 0);
});

test("health stays available in explicit degraded mode when the Rust origin is down", async () => {
  globalThis.fetch = async () => {
    throw new TypeError("simulated Rust origin outage");
  };

  const response = await worker.fetch(request("/healthz"), {
    ORIGIN_URL: "https://api.zpkg.net",
    ORIGIN_TIMEOUT_MS: "100",
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-zed-edge"), "registry");
  assert.equal(response.headers.get("x-zed-source"), "edge-fallback");
  assert.deepEqual(await response.json(), {
    ok: true,
    db: false,
    degraded: true,
    source: "edge-fallback",
    fallbacks: ["npm-public", "crates-io-public"],
  });
});

test("health reports the database and the bucket when the Workers are the backend", async () => {
  globalThis.fetch = async () => {
    throw new Error("the old API server must not be asked");
  };
  const works = { prepare: () => ({ first: async () => null }) };
  const broken = {
    prepare: () => {
      throw new Error("no database");
    },
  };
  const bucket = { head: async () => null };
  const noBucket = {
    head: async () => {
      throw new Error("no bucket");
    },
  };
  const health = async (DB, ARTIFACTS) => {
    const response = await worker.fetch(request("/healthz"), { REGISTRY_BACKEND: "edge", DB, ARTIFACTS });
    const { ok, db, storage, degraded } = await response.json();
    return [response.status, ok, db, storage, degraded];
  };
  assert.deepEqual(await health(works, bucket), [200, true, true, true, false]);
  assert.deepEqual(await health(broken, bucket), [200, true, false, true, true]);
  assert.deepEqual(await health(undefined, bucket), [200, true, false, true, true]);
  assert.deepEqual(await health(works, noBucket), [503, false, true, false, true]);
});
