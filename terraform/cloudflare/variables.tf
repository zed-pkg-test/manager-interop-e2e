variable "account_id" {
  description = "Cloudflare account id (also the R2 S3 endpoint host prefix)"
  type        = string
}

variable "zone_id" {
  description = "Cloudflare zone id for zpkg.net"
  type        = string
}

variable "r2_location" {
  description = "R2 bucket location hint (e.g. wnam, enam, weur)"
  type        = string
  # All four live zed-pkg buckets are in Eastern North America. Keeping the
  # declaration exact prevents an import from proposing bucket replacement.
  default = "enam"
}

variable "marketing_origin" {
  description = "Origin for the marketing site (GitHub Pages)"
  type        = string
  default     = "zed-pkg.github.io"
}
