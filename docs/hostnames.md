# zpkg.net public hostnames

Cloudflare is the only backend. No server runs behind any of these names.

| Hostname | Worker | What it serves |
| --- | --- | --- |
| `app.zpkg.net` | `app-proxy`, `accounts` | The one website where people manage packages, organizations and tokens. |
| `web.zpkg.net`, `user.zpkg.net` | `web-proxy`, `user-proxy` | Redirects to `app.zpkg.net`. |
| `auth.zpkg.net` | `accounts` | The older address of the website. It redirects there, and GitHub returns to it after a sign-in. |
| `org.zpkg.net` | `org-proxy` | Organization login: redirects to `app.zpkg.net/orgs`. |
| `registry.zpkg.net` | `registry-proxy` | For machines: only the registry's own routes. A browser that opens `/` gets a link to `app.zpkg.net`. |
| `api.zpkg.net` | `api-proxy` | The same routes as `registry.zpkg.net`, handed to `registry-proxy` over a service binding. Every other path is a 404. |
| `cdn.zpkg.net` | `cdn-proxy` | Public files by their hash, signed metadata, and files of other public registries. |

The redirects are temporary (302), because browsers remember permanent ones,
and they never pass on a path or a query. An old link can carry a return
address or a sign-in code.

Organization login accepts `/ORG`, `/orgs/ORG`, or `/login?org=ORG` and sends
the browser to `https://app.zpkg.net/orgs`, which lists all of a person's orgs.
Only a bounded lowercase slug is accepted.

A merge to `main` that changes `workers/` deploys every Worker. To take a
Worker back to its previous version, use `wrangler rollback`. No step makes an
R2 bucket public.
