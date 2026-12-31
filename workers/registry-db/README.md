# Registry database

One D1 database, `zpkg-registry`, shared by `registry-proxy` and `accounts`.

- **D1 decides who may write:** users, sessions, tokens, orgs, members, the package catalogue and an audit log.
- **R2 decides what exists.** A version is claimed by one create-if-absent write, and installs read only R2. If D1 is down, publishing stops and installs continue.
- **R2 also keeps how each version got there** in the object's metadata: when it was received, the org id, the user, the token, and how the repository was checked. `versions` can be rebuilt from it.
- Tokens and sessions are stored as SHA-256 hashes. There are no passwords.

## Set it up once

1. `npx wrangler d1 create zpkg-registry`, then put the printed id into the `wrangler.toml` of `registry-proxy`, `accounts` and `registry-backup`.
2. Give the deploy token (`CLOUDFLARE_WORKERS_DEPLOY_TOKEN`) the "D1 Edit" permission.
3. Create a GitHub OAuth app with the callback `https://auth.zpkg.net/callback`. Put its client id into `accounts/wrangler.toml` and `registry-proxy/wrangler.toml`, and its secret into the repository secret `ZPKG_OAUTH_CLIENT_SECRET`.
4. `npx wrangler r2 bucket create zpkg-registry-backups`. Keep it private, and bind no other Worker to it. Then lock new copies for 30 days, so that not even the backup Worker or the deploy token's bucket access can delete them: `npx wrangler r2 bucket lock add zpkg-registry-backups recent d1/ --retention-days 30`.

Each deploy applies new files in `migrations/`. A migration may only add, because the previous Workers still run while it is applied.

## Orgs

The org `foo` belongs to github.com/foo. Signing in with that account is the proof. For a GitHub organization, one of its owners shows their organizations, which asks GitHub for `read:org` once; we revoke that access token right after. Members who are not owners cannot claim. A proof is good for an hour; `account_proofs` holds it. `orgs.verified_by` keeps the account's permanent id. A person who renames or deletes the account later keeps the org, and the next holder of the name cannot take it. The operator settles disputes.

 `isReservedOrg` in `shared/registry-db.js` holds the names nobody can claim: ours, other registries, well-known hosts, and top-level domains (`shared/top-level-domains.js`), because `@com.acme.http` would read as a package of acme.com's owner. An org that already has packages in R2 cannot be claimed either, in any spelling; an operator gives it to its owner.

To give a reserved name, or an org with older packages, to a person who has signed in, an administrator of this repository starts the workflow `give an organization to a person`. The first run only shows what it would write; tick `write` in the second. It refuses an org that has members, and it finds the person by the permanent GitHub number. The Cloudflare token it uses can already write to the database.

### Transfers

`shared/org-transfers.js` hands an org to somebody else. An owner names an account, and that person has five days to prove the org's name and approve. Then either side can still stop it for seven days, unless the org never published. `finishTransfers` then replaces all members with the new holder, revokes the org's tokens and gives the org a new id, so the old repositories no longer vouch for it. Names given by the operator cannot be transferred this way.

The pages are under `/transfers` on app.zpkg.net, and the accounts Worker finishes due transfers every hour. Both are off until `TRANSFERS_ENABLED` in `accounts/wrangler.toml` is `"true"`; setting it back holds transfers that are under way, and they get a new week when it is on again. Starting and approving need a sign-in from the last 10 minutes. Everybody concerned sees a notice on every page. When orgs can have more than one owner, the co-owners need that notice after the transfer too.

## Publishing

A publisher must control the GitHub repository that the manifest names. The repository, or its owner's `.github` repository, holds `.well-known/zpkg-verify.txt` with the line `zpkg-verify=<org id>`. A refused publish prints the exact line. A repository that was renamed must be declared by its current name. Other Git hosts are not checked yet, and are recorded as `unchecked_host`. A manifest without a repository is refused.

`published_at` is the time the publisher wrote, because signatures cover it. `registry_received_at` is the registry's own time. Use that one to decide how old a release is.

One account may publish 200 versions and 1 GiB in 24 hours. The operator token has no limit. It works only in orgs that have no members.

One address may search 60 times a minute (`READ_LIMIT` in `registry-proxy/wrangler.toml`).

Repository and mirror addresses must be `https` with a public host name, or `git@github.com:owner/repo`.

Every version carries `checks`. `checks.repository` is `proven` when the repository names the org, `unchecked_host` for a host we cannot ask, `operator`, or `none` for a version from before these checks. Tags, commits and signatures are the publisher's word and always say `unchecked`; the registry stores them without comparing them to anything.

A token may do only what was ticked when it was made: `upload`, `yank` or `claim`.

## Versions from before accounts

The operator token published these without a repository check. They have no `receivedAt` in their R2 metadata, and `repo_check` is `none` if they are recorded. List every stored version with an R2 key that can only read:

```sh
aws s3 ls s3://zed-pkg-artifacts/metadata/ --recursive --endpoint-url https://<account id>.r2.cloudflarestorage.com
```

## Backups

`registry-backup` copies the database to the bucket `zpkg-registry-backups` every day at 07:17 UTC and keeps 90 days. A copy has every table except `sessions` and `account_proofs`. A failed run shows as an error on the Worker's Cron Events page, and old copies are removed only after a new one is stored.

To restore, create a new database, apply the migrations, and then:

```sh
npx wrangler r2 object get zpkg-registry-backups/<key> --remote --file backup.jsonl.gz
node scripts/restore-registry-backup.mjs backup.jsonl.gz > restore.sql
npx wrangler d1 execute <new database> --remote --file restore.sql
```

The restore marks every token revoked, because a token revoked after the backup would otherwise work again. People create new ones.

Before you point the three `wrangler.toml` files at the new database id, repeat what happened after the backup was taken. The old database's `audit_log` lists token, org and publishing changes; disabled accounts are only in its `users.disabled_at`:

- disable the accounts that were disabled since (`UPDATE users SET disabled_at = ... WHERE id = ...`);
- add the orgs that were claimed since, with their owners, before anyone can sign in. Otherwise somebody else can claim one that has no packages yet;
- add members who joined an org since, and take out those who were removed;
- record versions that were published, and yank versions that were yanked. R2 has both.
- set `removed_at` again on versions that were taken down, or the copy job publishes them once more. The old database's `versions.removed_at` lists them.

If the old database cannot be read, check the accounts by hand before anyone can sign in.

D1 Time Travel (`npx wrangler d1 time-travel`) is quicker for a mistake in the last few days, but it brings back revoked tokens and disabled accounts in the same way. Right after it, run `UPDATE tokens SET revoked_at = unixepoch() WHERE revoked_at IS NULL`, `DELETE FROM sessions`, and the list above.

## Package files on GitHub

`scripts/copy-to-github-releases.mjs` copies every published file to the releases of the public repository `zpkg-files/package-files`, at an address that follows from its SHA-256:

```text
https://github.com/zpkg-files/package-files/releases/download/files-<first 3 hex>/<sha256>.tar.gz
```

A release holds 1000 files. A file that no longer fits goes to a release of its own, `file-<sha256>`, under the same file name.

With a lockfile, a client can install from there when zpkg.net, the Workers and R2 are all down. The copies hold no list of versions, so choosing a new version still needs the registry.

It runs every hour in that repository, with the repository's own token, so the registry holds no GitHub credential. The workflow to put there is `docs/package-files-workflow.yml`. GitHub turns off the schedule of a repository without commits for 60 days; it sends an email first.

The text of the release `copy-state` says how far it got and which files wait for another try. After a restore of the database, start the workflow by hand with `from_start`, because the numbers it counts by may have changed.

A yanked version keeps its copy. To take a file down:

1. Yank the version, and run `UPDATE versions SET removed_at = unixepoch() WHERE org = ... AND name = ... AND version = ...`. Keep the row, because the copy job counts by it.
2. Delete `<sha256>.tar.gz` or `.zip` from R2 and from the release. Keep the version's JSON document in R2, so nobody can publish other bytes under the same version.

## Going back to the API server

Import every version in R2 into the API server first. Its 404 is final, so a package it does not know disappears. Then set `REGISTRY_BACKEND` to `"origin"` and deploy.
