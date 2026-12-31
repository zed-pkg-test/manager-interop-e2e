# zpkg.net DNS cutover runbook

The public domain is **zpkg.net**. `zpkg.tech` is parked for a future purpose
and must not accumulate app records. Both zones are on Cloudflare
(`maya`/`memphis` nameservers); zone ids (per the 2026-08-07 audit backup doc
in Linear): zpkg.net `b559136046dcffc550ee8b3ed49cdf09`, zpkg.tech
`4fbe6fea03ef155acfaabb906fe7489c`, account `62b833940607839add74bd2379cac303`.

State inherited from the 2026-08-07 Cloudflare audit/hardening pass (Linear
docs "Cloudflare — 2026-08-07 audit…" and "…DNS backup — pre-change
snapshot"): both zpkg zones already run `ssl: strict`, `min_tls_version: 1.2`,
`always_use_https: on`; zpkg.net carries SPF/DMARC/null-MX anti-spoofing
records (now declared in this module — import them); zpkg.tech carries only its three anti-spoofing records, which
deliberately stay dashboard-managed.

## Hostname map

| Hostname | Serves | Backed by |
| --- | --- | --- |
| `zpkg.net` (+ `www`) | Marketing site | GitHub Pages (`zed-pkg/zed-pkg.github.io`) |
| `user.zpkg.net` | Redirect to `app.zpkg.net` | Worker `user-proxy` |
| `api.zpkg.net` | The registry's routes, for clients that use this name | Worker `api-proxy`, which hands them to `registry-proxy` |
| `registry.zpkg.net` | Registry slice only | Worker `registry-proxy`: packages from its own database, and those of 13 other public registries from there. A GitHub repository never answers for a package. |
| `web.zpkg.net` | Redirect to `app.zpkg.net` | Worker `web-proxy` |
| `app.zpkg.net` | The one website for managing packages | Worker `app-proxy`, which hands requests to `accounts` |
| `auth.zpkg.net` | Older address of the website; GitHub returns to it after a sign-in | Custom Domain of the `accounts` Worker, which makes its DNS and TLS. |
| `cdn.zpkg.net` | Public artifacts | Exact `cdn.zpkg.net/*` Worker Route for `zpkg-cdn`, with a private `zed-pkg-artifacts` binding. **Not** an R2 custom domain or k8s origin. |
| `org.zpkg.net` | Organization login | Originless `zpkg-org-proxy` Custom Domain. Cloudflare creates DNS and TLS; redirects go only to `https://app.zpkg.net/orgs`. |

The records of `api`, `registry`, `web`, `app` and `user` are proxied `AAAA`
records to `100::`, the discard prefix. A Worker route needs a proxied record to
run on; nothing is ever sent to the address. There is no server or tunnel behind
these names. The Hetzner and AWS records and the tunnel to a workstation were
removed on 2026-12-31.

Defaults that already point here: `zed-cli` ships with
`registry.zpkg.net` (zed-cli#228), and `zed-interfaces`
`DEFAULT_REGISTRY_URL` is `https://registry.zpkg.net`
(`src/rust/registry.rs` after the polyglot layout move).
`DEFAULT_R2_PUBLIC_BASE` is `https://cdn.zpkg.net` — that hostname is the
Worker boundary above, not a rewrite of the registry origin.

## Status and deployment gate

The records are declared in Terraform and checked by the drift script.
`cdn.zpkg.net` is allowlisted separately because its existing proxied record is
intercepted by a Worker Route; `auth.zpkg.net` and `org.zpkg.net` are allowlisted
because their Worker Custom Domains own the records.

Terraform has no shared state and has never been applied from CI. The steps
below are what a rebuild or a second operator would follow, not outstanding work.

## One-time apply

1. **Token.** Create a Cloudflare API token scoped to Zone:DNS:Edit on
   `zpkg.net` (plus account R2 write if you want terraform to manage the
   buckets in the same apply). Export it as `CLOUDFLARE_API_TOKEN` — it is
   deliberately not a terraform variable. The athleto/fiducia/sonus tokens on
   disk are zone-scoped elsewhere; a broader DNS-edit token was granted
   temporarily during the 2026-08-07 audit (see the audit doc) — if it is
   still live, prefer minting the narrow zone token anyway.
2. **tfvars.** `cp terraform.tfvars.example terraform.tfvars` — the example
   already carries the real `account_id` and `zpkg.net` `zone_id`.
3. **Import the existing records.** Every record in `main.tf` is live. Import
   them all, so that the first plan changes nothing instead of failing on a name
   that exists:

   ```sh
   # list records to get <record_id>
   curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
     "https://api.cloudflare.com/client/v4/zones/<zone_id>/dns_records?name=registry.zpkg.net" | jq '.result[] | {id, type, content, proxied}'
   terraform import cloudflare_dns_record.registry <zone_id>/<record_id>
   ```

   Import all four existing R2 buckets too (for example,
   `terraform import cloudflare_r2_bucket.artifacts <account_id>/zed-pkg-artifacts`);
   see `docs/r2-buckets.md` for the complete inventory.
4. **Plan/apply.** After the imports, the plan must be empty but for the
   records' comments. The R2 bucket resources need a token with account R2
   read/write; with a DNS-only token, import the four existing buckets
   separately or `-target` the DNS records.
5. **GitHub Pages custom domain.** After the apex record resolves:

   ```sh
   gh api -X PUT repos/zed-pkg/zed-pkg.github.io/pages \
     -f "cname=zpkg.net" -F "https_enforced=false"
   # wait for GitHub to issue the cert (Settings → Pages shows progress), then:
   gh api -X PUT repos/zed-pkg/zed-pkg.github.io/pages -F "https_enforced=true"
   ```

   The repo also carries `public/CNAME` so a settings wipe self-heals on the
   next deploy. Optionally verify the domain org-wide (Org → Settings →
   Verified domains) to protect against takeover.
## Keeping the zone synced with the repo

CI runs `scripts/check-cloudflare-drift.sh` (workflow `cloudflare drift`) on
terraform PRs, weekly, and on dispatch — it compares the live zone against
the records declared in `terraform/cloudflare/main.tf` and fails on missing,
divergent, or unmanaged records. To arm it, add:

- repo secret `CLOUDFLARE_DNS_READ_TOKEN` — a second, read-only token
  (Zone:DNS:Read on zpkg.net only), never the edit token;
- repo variable `ZPKG_NET_ZONE_ID`.

Until both exist the job succeeds with a "not configured" notice. When the
edit token gains a second operator or CI applies, enable the commented R2
`backend "s3"` block in `main.tf` first — two concurrent local states against
one zone will silently fight.

## Verification

```sh
dig +short zpkg.net            # GitHub Pages IPs (185.199.108-111.153)
dig +short web.zpkg.net        # Cloudflare edge IPs
dig +short org.zpkg.net        # Cloudflare edge IPs after org-proxy deployment
curl -sI https://zpkg.net | head -3
curl -s https://web.zpkg.net/healthz
curl -s https://registry.zpkg.net/v1/packages/npm/left-pad | head -c 200
curl -sI 'https://org.zpkg.net/login?org=zed-pkg'
# After workers/cdn-proxy is deployed:
curl -sI https://cdn.zpkg.net/ | head -5    # 404 on missing key is success; not an origin error
```
