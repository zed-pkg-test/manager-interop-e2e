import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test } from "node:test";

import { encodeNativeCoordinate } from "../../shared/native-registry-catalog.js";
import worker from "./index.js";

const realFetch = globalThis.fetch;

// Workers have this class and Node does not. tests/public-fallback.test.mjs
// runs the same path with the real one.
crypto.DigestStream ??= class extends WritableStream {
  constructor() {
    const hash = createHash("sha256");
    const { promise, resolve, reject } = Promise.withResolvers();
    super({
      write: (chunk) => void hash.update(chunk),
      close: () => resolve(new Uint8Array(hash.digest()).buffer),
      abort: reject,
    });
    this.digest = promise;
  }
};

afterEach(() => {
  globalThis.fetch = realFetch;
});

function request(path) {
  return new Request(`https://registry.zpkg.net${path}`);
}

function responseWithUrl(body, init, url) {
  const response = new Response(body, init);
  Object.defineProperty(response, "url", { value: url });
  return response;
}

test("registry proxy lists Terraform module versions through the public module protocol", async () => {
  const coordinate = encodeNativeCoordinate("hashicorp/consul/aws");
  const versionsUrl = "https://registry.terraform.io/v1/modules/hashicorp/consul/aws/versions";

  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://registry.terraform.io/v1/modules/hashicorp/consul/aws") {
      return Response.json({ namespace: "hashicorp", name: "consul", provider: "aws" });
    }
    if (url.startsWith("https://api.zpkg.net/")) {
      return new Response(null, { status: 503 });
    }
    if (url === versionsUrl) {
      return responseWithUrl(
        JSON.stringify({
          modules: [
            {
              versions: [
                { version: "0.2.0" },
                { version: "0.1.0" },
              ],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
        versionsUrl,
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const response = await worker.fetch(
    request(`/v1/packages/terraform/${coordinate}`),
    { ORIGIN_URL: "https://api.zpkg.net" },
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-zed-source"), "native-terraform");
  const metadata = await response.json();
  assert.deepEqual(metadata.versions, ["0.2.0", "0.1.0"]);
  assert.equal(metadata.latest, "0.2.0");
  assert.equal(metadata.native_host, "terraform");
});

test("registry proxy resolves and hashes a confined Terraform module tarball", async () => {
  const coordinate = encodeNativeCoordinate("hashicorp/consul/aws");
  const downloadEndpoint =
    "https://registry.terraform.io/v1/modules/hashicorp/consul/aws/0.1.0/download";
  const artifactUrl =
    "https://codeload.github.com/hashicorp/terraform-aws-consul/tar.gz/e9ceb573687c3d28516c9e3714caca84db64a766";
  const artifact = new TextEncoder().encode("terraform-module-tar-gz");
  const seen = [];

  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://registry.terraform.io/v1/modules/hashicorp/consul/aws") {
      return Response.json({ namespace: "hashicorp", name: "consul", provider: "aws" });
    }
    seen.push(url);
    if (url.startsWith("https://api.zpkg.net/")) {
      return new Response(null, { status: 503 });
    }
    if (url === downloadEndpoint) {
      return responseWithUrl(
        null,
        {
          status: 204,
          headers: {
            "x-terraform-get":
              "git::https://github.com/hashicorp/terraform-aws-consul?ref=e9ceb573687c3d28516c9e3714caca84db64a766",
          },
        },
        downloadEndpoint,
      );
    }
    if (url === artifactUrl) {
      return responseWithUrl(
        artifact,
        {
          status: 200,
          headers: {
            // GitHub sends no content-length with these.
            "content-type": "application/gzip",
          },
        },
        artifactUrl,
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const response = await worker.fetch(
    request(`/v1/packages/terraform/${coordinate}/versions/0.1.0`),
    { ORIGIN_URL: "https://api.zpkg.net" },
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-zed-source"), "native-terraform");
  const metadata = await response.json();
  assert.equal(metadata.format, "tar.gz");
  assert.equal(metadata.size, artifact.byteLength);
  assert.match(metadata.sha256, /^[a-f0-9]{64}$/);
  assert.equal(metadata.download_url, artifactUrl);
  assert.deepEqual(seen, [
    `https://api.zpkg.net/v1/packages/terraform/${coordinate}/versions/0.1.0`,
    downloadEndpoint,
    artifactUrl,
  ]);
});

test("Terraform providers remain fail-closed and never reach the module API", async () => {
  const providerCoordinate = encodeNativeCoordinate("hashicorp/aws");
  const seen = [];

  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://registry.terraform.io/v1/modules/hashicorp/consul/aws") {
      return Response.json({ namespace: "hashicorp", name: "consul", provider: "aws" });
    }
    seen.push(url);
    if (url.startsWith("https://api.zpkg.net/")) {
      return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 404 });
  };

  const response = await worker.fetch(
    request(`/v1/packages/terraform/${providerCoordinate}/versions/6.0.0`),
    { ORIGIN_URL: "https://api.zpkg.net" },
  );

  assert.equal(response.status, 503);
  assert.equal(
    seen.some((url) => url.startsWith("https://registry.terraform.io/v1/modules/")),
    false,
  );
});

test("Terraform module fallback rejects arbitrary getter transports before artifact I/O", async () => {
  const coordinate = encodeNativeCoordinate("hashicorp/consul/aws");
  const downloadEndpoint =
    "https://registry.terraform.io/v1/modules/hashicorp/consul/aws/0.1.0/download";
  const seen = [];

  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://registry.terraform.io/v1/modules/hashicorp/consul/aws") {
      return Response.json({ namespace: "hashicorp", name: "consul", provider: "aws" });
    }
    seen.push(url);
    if (url.startsWith("https://api.zpkg.net/")) {
      return new Response(null, { status: 503 });
    }
    if (url === downloadEndpoint) {
      return responseWithUrl(
        null,
        {
          status: 204,
          headers: {
            "x-terraform-get":
              "git::https://github.com/hashicorp/terraform-aws-consul.git?ref=v0.1.0",
          },
        },
        downloadEndpoint,
      );
    }
    return new Response(null, { status: 404 });
  };

  const response = await worker.fetch(
    request(`/v1/packages/terraform/${coordinate}/versions/0.1.0`),
    { ORIGIN_URL: "https://api.zpkg.net" },
  );

  assert.equal(response.status, 404);
  assert.deepEqual(seen.slice(0, 2), [
    `https://api.zpkg.net/v1/packages/terraform/${coordinate}/versions/0.1.0`,
    downloadEndpoint,
  ]);
  assert.equal(
    seen.some((url) => url.startsWith("https://codeload.github.com/")),
    false,
  );
});

test("an artifact that is empty, too large or cut short is not offered", async () => {
  const coordinate = encodeNativeCoordinate("hashicorp/consul/aws");
  const megabyte = new Uint8Array(1024 * 1024);
  let sent = 0;
  const endless = () =>
    new ReadableStream({
      pull(controller) {
        sent += 1;
        controller.enqueue(megabyte);
      },
    });
  const cutShort = () =>
    new ReadableStream({
      start: (controller) => controller.enqueue(megabyte),
      pull: (controller) => controller.error(new Error("connection lost")),
    });
  for (const [body, headers] of [
    [new Uint8Array(0), {}],
    [endless(), {}],
    [cutShort(), {}],
    [new Uint8Array(10), { "content-length": "11" }],
    [new Uint8Array(10), { "content-length": String(64 * 1024 * 1024) }],
  ]) {
    globalThis.fetch = async (input) =>
      String(input.url ?? input).startsWith("https://codeload.github.com/")
        ? new Response(body, { status: 200, headers })
        : new Response(null, {
            status: 204,
            headers: { "x-terraform-get": "git::https://github.com/hashicorp/terraform-aws-consul?ref=e9ceb573687c3d28516c9e3714caca84db64a766" },
          });
    const response = await worker.fetch(
      request(`/v1/packages/terraform/${coordinate}/versions/0.1.0`),
      { ORIGIN_URL: "" },
    );
    assert.equal(response.status, 503);
  }
  assert.ok(sent < 40, `read ${sent} MiB`);
});
