terraform {
  required_version = ">= 1.6"
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
  }

  # Local state by default; switch to an R2/S3 remote backend for teams.
  # backend "s3" {
  #   bucket                      = "zed-tfstate"
  #   key                         = "cloudflare/terraform.tfstate"
  #   region                      = "auto"
  #   endpoints                   = { s3 = "https://<account_id>.r2.cloudflarestorage.com" }
  #   skip_credentials_validation = true
  #   skip_region_validation      = true
  #   skip_requesting_account_id  = true
  # }
}

# Token comes from the CLOUDFLARE_API_TOKEN environment variable (house
# convention: never a tf variable — it leaks into tfvars and plan files).
# Needs Zone:DNS:Edit on zpkg.net plus account R2 write for the buckets.
provider "cloudflare" {}

# Artifact storage: zed-pkg is the primary host of package tarballs/zips.
resource "cloudflare_r2_bucket" "artifacts" {
  account_id = var.account_id
  name       = "zed-pkg-artifacts"
  location   = var.r2_location
}

resource "cloudflare_r2_bucket" "artifacts_dev" {
  account_id = var.account_id
  name       = "zed-pkg-artifacts-dev"
  location   = var.r2_location
}

# Sibling test-org canaries (zed-pkg-test). Same account so Workers and
# wrangler can bind them; not public. Created live 2026-08-08 (ENAM).
resource "cloudflare_r2_bucket" "artifacts_e2e" {
  account_id = var.account_id
  name       = "zed-pkg-artifacts-e2e"
  location   = var.r2_location
}

resource "cloudflare_r2_bucket" "static_registry_e2e" {
  account_id = var.account_id
  name       = "zed-pkg-static-registry-e2e"
  location   = var.r2_location
}

# The production bucket stays private. `cdn.zpkg.net` is an exact Worker Route
# declared in workers/cdn-proxy/wrangler.toml; the Worker reads through its R2
# binding and exposes only the audited public key shapes. Do not attach an R2
# custom domain or make the bucket public: either would bypass the Worker's
# read-only key-space confinement.

# ---------------------------------------------------------------------------
# zpkg.net — the public domain. (zpkg.tech is parked for a future purpose and
# intentionally has no records here.)
#
#   zpkg.net / www.zpkg.net  -> GitHub Pages marketing site (zed-pkg.github.io)
#   api / registry / web / app / user.zpkg.net
#                            -> Worker routes; the DNS record has no origin
#   org.zpkg.net             -> originless Worker Custom Domain for bounded
#                               organization login redirects (DNS/cert Worker-owned)
#   cdn.zpkg.net             -> Worker Route; private R2 binding first, then
#                               explicitly public GitHub/npm/crates fallbacks
#
# The Pages records stay DNS-only permanently so GitHub can provision and
# renew its own certificate for the custom domain.
# ---------------------------------------------------------------------------

# Apex -> GitHub Pages. Cloudflare flattens the apex CNAME automatically.
resource "cloudflare_dns_record" "apex" {
  zone_id = var.zone_id
  name    = "zpkg.net"
  type    = "CNAME"
  content = var.marketing_origin
  proxied = false
  ttl     = 1
}

# GitHub Pages redirects www -> apex once the custom domain is set.
resource "cloudflare_dns_record" "www" {
  zone_id = var.zone_id
  name    = "www.zpkg.net"
  type    = "CNAME"
  content = var.marketing_origin
  proxied = false
  ttl     = 1
}

# Hostnames that a Worker route answers. A Worker needs a proxied record to run
# on, and the address in it is never used: 100:: is the discard prefix.
resource "cloudflare_dns_record" "api" {
  zone_id = var.zone_id
  name    = "api.zpkg.net"
  type    = "AAAA"
  content = local.worker_address
  proxied = true
  ttl     = 1
}

resource "cloudflare_dns_record" "registry" {
  zone_id = var.zone_id
  name    = "registry.zpkg.net"
  type    = "AAAA"
  content = local.worker_address
  proxied = true
  ttl     = 1
}

resource "cloudflare_dns_record" "web" {
  zone_id = var.zone_id
  name    = "web.zpkg.net"
  type    = "AAAA"
  content = local.worker_address
  proxied = true
  ttl     = 1
}

resource "cloudflare_dns_record" "app" {
  zone_id = var.zone_id
  name    = "app.zpkg.net"
  type    = "AAAA"
  content = local.worker_address
  proxied = true
  ttl     = 1
}

resource "cloudflare_dns_record" "user" {
  zone_id = var.zone_id
  name    = "user.zpkg.net"
  type    = "AAAA"
  content = local.worker_address
  proxied = true
  ttl     = 1
}

locals {
  worker_address = "100::"
}

# Email anti-spoofing: zpkg.net sends no mail, and says so. These three were
# created live during the 2026-08-07 Cloudflare hardening pass (see the
# "Cloudflare DNS backup — 2026-08-07" Linear doc); managed here so the drift
# check owns them. zpkg.tech carries the same three records but that zone is
# parked and stays dashboard-managed. Import all three before the first apply.
resource "cloudflare_dns_record" "spf" {
  zone_id = var.zone_id
  name    = "zpkg.net"
  type    = "TXT"
  content = "\"v=spf1 -all\""
  proxied = false
  ttl     = 1
}

resource "cloudflare_dns_record" "dmarc" {
  zone_id = var.zone_id
  name    = "_dmarc.zpkg.net"
  type    = "TXT"
  content = "\"v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s\""
  proxied = false
  ttl     = 1
}

resource "cloudflare_dns_record" "null_mx" {
  zone_id  = var.zone_id
  name     = "zpkg.net"
  type     = "MX"
  content  = "."
  priority = 0
  proxied  = false
  ttl      = 1
}
