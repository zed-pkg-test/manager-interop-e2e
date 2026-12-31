import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, test } from "node:test";

import worker from "./index.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function registry(reply) {
  const seen = [];
  return { seen, REGISTRY: { fetch: async (request) => (seen.push(request), reply()) } };
}

test("registry routes reach the registry Worker with their token, body and address", async () => {
  globalThis.fetch = async () => assert.fail("nothing may leave our Workers");
  const env = registry(() => Response.json({ ok: true }, { status: 201, headers: { "x-zed-edge": "registry", etag: '"a"' } }));
  const response = await worker.fetch(
    new Request("https://api.zpkg.net/v1/packages/acme/net.http/versions/1.0.0?x=1", {
      method: "PUT",
      headers: { authorization: "Bearer opaque", "cf-connecting-ip": "192.0.2.7" },
      body: "bytes",
    }),
    env,
  );
  const [request] = env.seen;
  assert.equal(request.url, "https://registry.zpkg.net/v1/packages/acme/net.http/versions/1.0.0?x=1");
  assert.equal(request.method, "PUT");
  assert.equal(request.headers.get("authorization"), "Bearer opaque");
  assert.equal(request.headers.get("cf-connecting-ip"), "192.0.2.7");
  assert.equal(await request.text(), "bytes");
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("x-zed-edge"), "api.zpkg.net");
  assert.equal(response.headers.get("etag"), '"a"');
});

test("every other path is a 404 and reaches nothing", async () => {
  globalThis.fetch = async () => assert.fail("nothing may leave our Workers");
  const env = registry(() => assert.fail("not a registry route"));
  for (const path of ["/", "/v1/account/me", "/v1/session/bootstrap", "/auth/sign-in", "/v1/packages/%2e%2e/x"]) {
    const response = await worker.fetch(
      new Request(`https://api.zpkg.net${path}`, { headers: { authorization: "Bearer opaque" } }),
      env,
    );
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await response.json()).error, "not_registry_route");
  }
});

test("a registry Worker that fails is a 503, not a crash", async () => {
  const env = { REGISTRY: { fetch: async () => { throw new Error("down"); } } };
  const response = await worker.fetch(new Request("https://api.zpkg.net/healthz"), env);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "30");
});

test("web and user only redirect, without the path, query or cookies", async () => {
  globalThis.fetch = async () => assert.fail("nothing may be forwarded");
  for (const [name, location] of [
    ["web", "https://app.zpkg.net/"],
    ["user", "https://app.zpkg.net/"],
  ]) {
    const { default: proxy } = await import(`../../${name}-proxy/src/index.js`);
    for (const path of ["/", "/auth/sign-in?next=https://evil.test&code=secret", "//evil.test"]) {
      const response = await proxy.fetch(
        new Request(`https://${name}.zpkg.net${path}`, { headers: { cookie: "session=opaque" } }),
      );
      assert.equal(response.status, 302, name);
      assert.equal(response.headers.get("location"), location);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      assert.equal(response.headers.get("x-zed-edge"), `${name}.zpkg.net`);
    }
    const posted = await proxy.fetch(new Request(`https://${name}.zpkg.net/`, { method: "POST", body: "token=x" }));
    assert.equal(posted.status, 405, name);
  }
});

test("no Worker is set up to forward to a server", async () => {
  const config = (name) => readFile(new URL(`../../${name}/wrangler.toml`, import.meta.url), "utf8");
  for (const name of ["api-proxy", "web-proxy", "app-proxy", "user-proxy"]) {
    assert.doesNotMatch(await config(name), /ORIGIN/, name);
    assert.match(await config(name), /workers_dev = false/);
  }
  assert.match(await config("api-proxy"), /service = "zpkg-registry-proxy"/);
  assert.match(await config("registry-proxy"), /^ORIGIN_URL = ""$/m);
});
