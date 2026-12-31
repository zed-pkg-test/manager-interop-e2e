import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { encodeNativeCoordinate } from "../../shared/native-registry-catalog.js";
import worker from "./index.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answers from `pages` only, and notes what was asked for. */
function serve(pages) {
  const seen = [];
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://api.zpkg.net/")) return new Response(null, { status: 503 });
    seen.push(url);
    const page = pages[url];
    if (!page) throw new Error(`unexpected fetch ${url}`);
    return typeof page === "function" ? page(new Headers(init?.headers)) : Response.json(page);
  };
  return seen;
}

async function get(org, name) {
  const key = /^[a-z0-9-]+$/.test(name) ? name : encodeNativeCoordinate(name);
  const response = await worker.fetch(
    new Request(`https://registry.zpkg.net/v1/packages/${org}/${key}`),
    { ORIGIN_URL: "https://api.zpkg.net" },
  );
  return { status: response.status, body: await response.json() };
}

test("a registry's aliases and other spellings get the one name, without a lookup", async () => {
  const seen = serve({});
  for (const [org, name, right] of [
    ["npmjs", "left-pad", "npm/left-pad"],
    ["cargo", "serde", "crates-io/serde"],
    ["pypi", "typing_extensions", "pypi/typing-extensions"],
    ["pypi", "Zope.Interface", "pypi/zope-interface"],
    ["nuget", "Newtonsoft.Json", "nuget/newtonsoft.json"],
    ["packagist", "Psr/Log", "packagist/psr/log"],
  ]) {
    const { status, body } = await get(org, name);
    assert.equal(status, 404, `${org}/${name}`);
    assert.equal(body.message, `use the name ${right}`);
  }
  assert.deepEqual(seen, []);
});

test("a crate is found only as its owner spells it", async () => {
  const crate = { crate: { id: "serde_json" }, versions: [{ num: "1.0.0" }] };
  serve({
    "https://crates.io/api/v1/crates/serde_json": crate,
    "https://crates.io/api/v1/crates/serde-json": crate,
  });
  assert.equal((await get("crates-io", "serde_json")).status, 200);
  assert.equal((await get("crates-io", "serde-json")).status, 404);
});

test("a Terraform module is found only as its owner spells it", async () => {
  const root = "https://registry.terraform.io/v1/modules";
  const module = { namespace: "Azure", name: "naming", provider: "azurerm" };
  const versions = { modules: [{ versions: [{ version: "0.4.2" }] }] };
  serve({
    [`${root}/Azure/naming/azurerm`]: module,
    [`${root}/azure/naming/azurerm`]: module,
    [`${root}/Azure/naming/azurerm/versions`]: versions,
    [`${root}/azure/naming/azurerm/versions`]: versions,
  });
  assert.equal((await get("terraform", "Azure/naming/azurerm")).status, 200);
  assert.equal((await get("terraform", "azure/naming/azurerm")).status, 404);

  // No description means no answer, not a missing package.
  serve({
    [`${root}/Azure/naming/azurerm`]: () => new Response(null, { status: 500 }),
    [`${root}/Azure/naming/azurerm/versions`]: versions,
  });
  assert.equal((await get("terraform", "Azure/naming/azurerm")).status, 503);
});

test("a package that its registry does not have is not found", async () => {
  serve({
    "https://registry.npmjs.org/no-such": () => Response.json({}, { status: 404 }),
  });
  assert.equal((await get("npm", "no-such")).status, 404);
});

test("npm's short answer is used when the full one is too long", async () => {
  const body = { "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { dist: {} } } };
  const asked = [];
  serve({
    "https://registry.npmjs.org/big": (headers) => {
      asked.push(headers.get("accept"));
      const full = asked.length === 1;
      return Response.json(full ? { ...body, readme: "x".repeat(2 * 1024 * 1024) } : body);
    },
  });
  const { status, body: metadata } = await get("npm", "big");
  assert.equal(status, 200);
  assert.equal(metadata.latest, "1.0.0");
  assert.equal(asked[1], "application/vnd.npm.install-v1+json");
});

test("a name has one address", async () => {
  const seen = serve({
    "https://registry.npmjs.org/lodash": { versions: { "1.0.0": {} } },
    "https://crates.io/api/v1/crates/serde_json": {
      crate: { id: "serde_json" },
      versions: [{ num: "1.0.0" }],
    },
  });
  const status = async (path) =>
    (
      await worker.fetch(new Request(`https://registry.zpkg.net/v1/packages/${path}`), {
        ORIGIN_URL: "https://api.zpkg.net",
      })
    ).status;
  assert.equal(await status("npm/lodash"), 200);
  assert.equal(await status(`npm/${encodeNativeCoordinate("lodash")}`), 404);
  const address = encodeNativeCoordinate("serde_json");
  assert.equal(await status(`crates-io/${address}`), 200);
  // The last letter has spare bits, so others decode to the same name.
  assert.ok(address.endsWith("g"));
  for (const letter of "hijk") {
    assert.equal(await status(`crates-io/${address.slice(0, -1)}${letter}`), 404, letter);
  }
  assert.equal(seen.length, 2);
});

const goPage = (url, text) => () => {
  const response = new Response(text, { headers: { "content-type": "text/plain" } });
  Object.defineProperty(response, "url", { value: url });
  return response;
};

test("a Go module is found only under the name in its go.mod", async () => {
  const page = (path, text) => {
    const url = `https://proxy.golang.org/${path}`;
    return { [url]: goPage(url, text) };
  };
  const untagged = "v0.0.0-20261221221335-b60be12c2001";
  const latest = (path, Version) => ({
    [`https://proxy.golang.org/${path}/@latest`]: () => Response.json({ Version }),
  });
  serve({
    ...page("github.com/!acme/kit/@v/list", "v1.0.0\nv11.0.0+incompatible\n"),
    ...latest("github.com/!acme/kit", "v1.0.0"),
    ...latest("github.com/acme/kit", "v1.0.0"),
    ...latest("github.com/acme/old", "v1.0.0"),
    ...page("github.com/acme/untagged/@v/list", ""),
    ...latest("github.com/acme/untagged", untagged),
    ...page(`github.com/acme/untagged/@v/${untagged}.mod`, "module github.com/acme/untagged\n"),
    ...page("github.com/!acme/kit/@v/v1.0.0.mod", "// a comment\nmodule github.com/Acme/kit // note\n\ngo 1.22\n"),
    ...page("github.com/acme/kit/@v/list", "v1.0.0\n"),
    // Go's proxy is behind here.
    ...page("github.com/acme/before/@v/list", "v2.3.8+incompatible\nv3.3.27+incompatible\nv3.4.0-rc.1+incompatible\n"),
    ...latest("github.com/acme/before", "v2.3.8+incompatible"),
    ...page("github.com/acme/before/@v/v3.3.27+incompatible.mod", "module github.com/acme/before\n"),
    ...page("github.com/acme/kit/@v/v1.0.0.mod", "module github.com/Acme/kit\n"),
    ...page("github.com/acme/old/@v/list", "v1.0.0\n"),
    ...page("github.com/acme/old/@v/v1.0.0.mod", 'module "example.com/new"\n'),
  });
  const found = await get("go-proxy", "github.com/Acme/kit");
  assert.equal(found.status, 200);
  // Go versions start with a `v`, which semver doesn't allow.
  assert.equal(found.body.version_scheme, "opaque");
  assert.equal(found.body.latest, "v1.0.0");
  assert.equal((await get("go-proxy", "github.com/acme/kit")).status, 404);
  assert.equal((await get("go-proxy", "github.com/acme/before")).body.latest, "v3.3.27+incompatible");
  assert.deepEqual((await get("go-proxy", "github.com/acme/untagged")).body.versions, [untagged]);
  // A module that moved still lists the versions from before.
  assert.equal((await get("go-proxy", "github.com/acme/old")).status, 200);
});

test("the latest version is the registry's newest stable one, not its last upload", async () => {
  const crate = "https://crates.io/api/v1/crates/kit";
  serve({
    [crate]: {
      crate: { id: "kit", name: "kit", newest_version: "0.1.1", max_version: "0.3.0-rc.1", max_stable_version: "0.2.0" },
      versions: ["0.1.1", "0.3.0-rc.1", "0.2.0"].map((num) => ({ num, yanked: false })),
    },
    "https://api.nuget.org/v3-flatcontainer/kit/index.json": {
      versions: ["1.0.0", "1.0.0.1", "1.0.0.2", "2.0.0-dev-01"],
    },
    [nugetListed("usnc")]: () => new Response(null, { status: 503 }),
    [nugetListed("ussc")]: { data: ["1.0.0", "1.0.0.1", "2.0.0-dev-01"] },
    "https://clojars.org/api/artifacts/acme/kit": {
      group_name: "acme",
      jar_name: "kit",
      latest_release: "2.0.0-alpha4",
      recent_versions: ["1.0.0", "2.0.0-alpha4"].map((version) => ({ version })),
    },
  });
  for (const [registry, name, latest] of [
    ["crates-io", "kit", "0.2.0"],
    ["nuget", "kit", "1.0.0.1"],
    ["clojars", "acme:kit", "1.0.0"],
  ]) {
    assert.equal((await get(registry, name)).body.latest, latest, registry);
  }
});

const nugetListed = (region) =>
  `https://azuresearch-${region}.nuget.org/autocomplete?id=kit&prerelease=true&semVerLevel=2.0.0`;

test("a NuGet version that its owner unlisted is marked as yanked", async () => {
  const listing = (listed, published) => ({ listed, published });
  const root = "https://api.nuget.org/v3/registration5-gz-semver2/kit";
  serve({
    "https://api.nuget.org/v3-flatcontainer/kit/index.json": { versions: ["1.0.0", "1.0.1", "1.0.2"] },
    [`${root}/1.0.0.json`]: listing(true, "2024-06-01T06:21:26.693+00:00"),
    [`${root}/1.0.1.json`]: listing(false, "1900-01-01T00:00:00+00:00"),
    [`${root}/1.0.2.json`]: () => new Response(null, { status: 503 }),
    ...Object.fromEntries(
      ["1.0.0", "1.0.1"].map((version) => [
        `https://api.nuget.org/v3-flatcontainer/kit/${version}/kit.${version}.nupkg`,
        () => new Response("zip", { headers: { "content-length": "3" } }),
      ]),
    ),
  });
  const version = async (number) => {
    const response = await worker.fetch(
      new Request(`https://registry.zpkg.net/v1/packages/nuget/kit/versions/${number}`),
      {},
    );
    return { status: response.status, body: await response.json() };
  };
  const listed = await version("1.0.0");
  assert.equal(listed.body.yanked, false);
  assert.equal(listed.body.published_at, "2024-06-01T06:21:26.693+00:00");
  assert.equal((await version("1.0.1")).body.yanked, true);
  // Not known, and that must not look like a good version.
  assert.equal((await version("1.0.2")).status, 503);
});

const mavenList = (...versions) =>
  new Response(
    `<metadata><groupId>org.acme</groupId><artifactId>kit</artifactId><versioning><release>${versions.at(-1)}</release><versions>${versions
      .map((version) => `<version>${version}</version>`)
      .join("")}</versions></versioning></metadata>`,
    { headers: { "content-type": "text/xml" } },
  );

test("the copy of Maven Central is asked only when Maven Central turns us away", async () => {
  const jar = "org/acme/kit/1.0.0/kit-1.0.0.jar";
  const copy = `https://maven-central.storage-download.googleapis.com/maven2/${jar}`;
  for (const [status, asked, answer] of [
    [404, false, 404],
    [403, true, 503],
    [429, true, 503],
    [503, true, 503],
  ]) {
    const seen = [];
    globalThis.fetch = async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      seen.push(url);
      if (url.endsWith("/maven-metadata.xml")) return mavenList("1.0.0");
      return new Response(null, { status: url === copy ? 404 : status });
    };
    const response = await worker.fetch(
      new Request(
        `https://registry.zpkg.net/v1/packages/maven/${encodeNativeCoordinate("org.acme:kit")}/versions/1.0.0`,
      ),
      {},
    );
    assert.equal(response.status, answer);
    assert.ok(seen.includes(`https://repo1.maven.org/maven2/${jar}`));
    assert.equal(seen.includes(copy), asked, String(status));
  }
});

const look = (path) =>
  worker.fetch(new Request(`https://registry.zpkg.net/v1/packages/${path}`), {});

test("Maven versions come from Maven Central's own list, or from its copy", async () => {
  const name = encodeNativeCoordinate("org.acme:kit");
  const list = "https://repo1.maven.org/maven2/org/acme/kit/maven-metadata.xml";
  let down = false;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/maven-metadata.xml")) {
      return down && url === list ? new Response(null, { status: 503 }) : mavenList("r09", "1.0.0");
    }
    assert.equal(url, "https://repo1.maven.org/maven2/org/acme/kit/1.0.0/kit-1.0.0.jar");
    return new Response("jar", {
      headers: { "content-length": "3", "last-modified": "Mon, 18 Dec 2023 20:49:31 GMT" },
    });
  };
  for (down of [false, true]) {
    const listing = await (await look(`maven/${name}`)).json();
    assert.equal(listing.latest, "1.0.0");
    assert.deepEqual(listing.versions.sort(), ["1.0.0", "r09"]);
  }
  const version = await (await look(`maven/${name}/versions/1.0.0`)).json();
  assert.equal(version.published_at, "2023-12-18T20:49:31.000Z");
  assert.equal((await look(`maven/${name}/versions/2.0.0`)).status, 404);
});

test("Maven's newest version is a stable one, and its list must be about the package", async () => {
  const listed = async (coordinate, release, ...versions) => {
    const [group, artifact] = coordinate.split(":");
    const xml = `<metadata><!-- <version>9.0</version> --><groupId>${group}</groupId>
      <artifactId>${artifact}</artifactId><versioning><release>${release}</release>
      ${versions.map((version) => `<version>${version}</version>`).join("")}</versioning></metadata>`;
    globalThis.fetch = async () => new Response(xml, { headers: { "content-type": "text/xml" } });
    return look(`maven/${encodeNativeCoordinate("org.acme:kit")}`);
  };
  for (const [latest, release, ...others] of [
    ["4.2.22.Final", "5.0.0.Alpha2", "4.2.22.Final", "4.2.9.Final"],
    ["2.26.1", "3.0.0-beta3", "2.26.1", "3.0-M1", "3.0-rc-1"],
    ["33.8.0-jre", "33.8.0-jre", "33.8.0-android", "r09"],
    ["7.1.1", "6.2.9", "7.1.1", "8.0.0-SNAPSHOT"],
    ["2.22.0", "2.22.0", "20030203.000550"],
    ["1.0-alpha", "1.0-alpha"],
  ]) {
    const answer = await listed("org.acme:kit", release, release, ...others);
    assert.equal((await answer.json()).latest, latest);
  }
  assert.equal((await listed("org.acme:other", "1.0.0", "1.0.0")).status, 404);
});

test("an npm package that is too long to read lists the names of its versions", async () => {
  let latest = "1.0.0";
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === "https://registry.npmjs.org/-/package/%40acme%2Fkit/dist-tags") {
      return Response.json({ latest });
    }
    if (url.startsWith("https://registry.npmjs.org/")) {
      return new Response("{}", {
        headers: { "content-type": "application/json", "content-length": String(9 * 1024 * 1024) },
      });
    }
    assert.equal(url, "https://data.jsdelivr.com/v1/package/npm/@acme/kit");
    return Response.json({ tags: { latest: "0.9" }, versions: ["2.0.0-beta", "1.0.0", "../bad"] });
  };
  const listing = await (await look(`npm/${encodeNativeCoordinate("@acme/kit")}`)).json();
  assert.equal(listing.latest, "1.0.0");
  assert.deepEqual(listing.versions, ["2.0.0-beta", "1.0.0"]);
  latest = "1.0.1";
  assert.equal((await look(`npm/${encodeNativeCoordinate("@acme/kit")}`)).status, 503);
});

const gemList = (text) => {
  const response = new Response(text, { headers: { "content-type": "text/plain; charset=utf-8" } });
  return Object.defineProperty(response, "url", { value: "https://rubygems.org/info/rake" });
};

test("a gem is refused when its file isn't the one RubyGems lists", async () => {
  const gem = "gem";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(gem));
  const real = Buffer.from(digest).toString("hex");
  for (const [sha, status] of [[real, 200], ["a".repeat(64), 503]]) {
    globalThis.fetch = async (input) =>
      String(input) === "https://rubygems.org/info/rake"
        ? gemList(`---\n13.2.1 |checksum:${sha},created_at:2026-01-02T00:00:00Z\n`)
        : new Response(gem, { headers: { "content-length": "3" } });
    const response = await look("rubygems/rake/versions/13.2.1");
    assert.equal(response.status, status);
    if (status === 200) assert.equal((await response.json()).sha256, real);
  }
});
