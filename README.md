# zed-infra

The infrastructure of [zed-pkg](https://zpkg.net). Everything runs on
Cloudflare: Workers, D1, R2 and DNS. No server and no other cloud is behind it.

```
workers/                 the registry, the website and the CDN (see workers/README.md)
terraform/cloudflare/    R2 artifact buckets + zpkg.net DNS
examples/self-hosting/   an example for running the older servers yourself; nothing here uses it
```

A merge to `main` that changes `workers/**` deploys the Workers.

## Terraform runbook

```sh
cd terraform/cloudflare
cp terraform.tfvars.example terraform.tfvars   # fill in token/account/zone
terraform init && terraform plan && terraform apply
```

## Environment secrets (sops + just + nix)

Provider credentials for zed-pkg (the zpkg.net Cloudflare zone token, Supabase
keys) live encrypted in `env/enc/<name>.env.enc` — sops with age recipients,
dotenv format, values-only encryption so the variable names double as a
reviewable schema. `env/template.env.example` documents every variable.

```sh
nix develop         # sops, age, just, ores-sops, kubectl, jq
just edit prod      # change a secret in place; plaintext never touches disk
just use prod       # decrypt and symlink ./.env for local tooling
just audit          # CI/pre-commit gate: nothing plaintext is committable
just cf-verify prod # prove the zone token actually authenticates
```

Secrets enter this store only via `just edit` (or `sops edit`) on a trusted
host. A credential that has transited chat, a shell command, or an unencrypted
file is burned: revoke it at the provider and mint a fresh one. Onboarding a
new machine or operator is a `.sops.yaml` recipient addition + `sops
updatekeys`; the flow is documented at the top of [.sops.yaml](.sops.yaml).

## License

MIT


## Database isolation tests

Run `npm ci --ignore-scripts && npm test` in [`infra-isolation/`](infra-isolation/README.md)
for the canonical/auth/admin infrastructure contract and adversarial tests.
The dedicated GitHub Actions check is offline; live isolation acceptance requires
fresh provider/AWS evidence and explicitly authorized read-only probes. Missing
projects, private endpoints, or evidence remain blocked rather than passing.
