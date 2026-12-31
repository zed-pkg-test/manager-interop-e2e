# Example: run the registry on your own servers

**Nothing in this folder is in use.** zpkg.net runs only on Cloudflare
(`workers/`). No job builds, checks or deploys these files, so expect to adapt
them.

They show how the two older Rust servers,
[zed-api-server.rs](https://github.com/zed-pkg/zed-api-server.rs) and
[zed-web-server.rs](https://github.com/zed-pkg/zed-web-server.rs), can run on
Kubernetes with Postgres and S3-compatible storage.

| Folder | What it holds |
| --- | --- |
| `k8s/manifests` | Kustomize bases with `dev` and `prod` overlays, and a Postgres for development |
| `k8s/bootstrap`, `k8s/apps` | Argo CD applications that point to those manifests |
| `k8s/zed-pkg-account`, `k8s/overlays` | The API and web console with accounts, and an overlay for an existing cluster |
| `terraform/aws` | An S3 bucket for the files, with a role that may only use that bucket |
| `terraform/shared-auth-rds` | A Postgres on RDS for the accounts |

Every address is a placeholder under `example.com`. Before you use an example,
replace the addresses, the repository, the image versions and the secrets.

```sh
kubectl kustomize examples/self-hosting/k8s/manifests/zed-api-server/overlays/dev
```
