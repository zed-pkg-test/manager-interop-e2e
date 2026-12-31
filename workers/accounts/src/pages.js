/** The HTML of app.zpkg.net. No script runs on any page. */

import { collisionKey } from "../../shared/package-segment.js";
import { notices } from "./transfer-pages.js";
import { CONTROL_FILE, controlLine } from "../../shared/repo-control.js";

const TOKEN_DAYS = [30, 90, 365];

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  // Not "no-referrer": with that, browsers send "Origin: null" with our own
  // forms, and the check in index.js refuses them.
  "referrer-policy": "same-origin",
  "strict-transport-security": "max-age=31536000",
  "x-content-type-options": "nosniff",
};

export function escape(text) {
  return String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function redirect(location, cookies = []) {
  const headers = new Headers({ ...SECURITY_HEADERS, location });
  for (const value of cookies) headers.append("set-cookie", value);
  return new Response(null, { status: 303, headers });
}

/** `title` is text, `body` is HTML. */
export function page(title, body, { status = 200, cookies = [], user = null } = {}) {
  const headers = new Headers({ ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" });
  for (const value of cookies) headers.append("set-cookie", value);
  const nav =
    user &&
    `<nav><a href="/">Packages</a> <a href="/orgs">Organizations</a> <a href="/tokens">Tokens</a>
     <form method="post" action="/logout"><button>Sign out ${escape(user.login)}</button></form></nav>`;
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escape(title)} · zpkg</title><style>
:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:48rem;margin:2rem auto;padding:0 1rem}
nav{display:flex;flex-wrap:wrap;gap:1rem;align-items:center;margin-bottom:2rem}nav form{margin:0 0 0 auto}
h1{overflow-wrap:anywhere}label{display:block;margin:.75rem 0}form{margin:.5rem 0}td form{margin:0}
pre{padding:1rem;border:1px solid;overflow:auto}.note{opacity:.7}.notice{border:1px solid;padding:.5rem 1rem}.wide{overflow-x:auto}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.4rem .8rem .4rem 0;border-bottom:1px solid #8884}
input,select,button,.button{font:inherit;padding:.3rem .6rem}.button{border:1px solid;border-radius:.3rem;text-decoration:none;color:inherit}
</style>${nav ?? ""}${notices(user?.notices ?? [])}<h1>${escape(title)}</h1>${body}</html>`,
    { status, headers },
  );
}

export function problem(title, reason, back, user, status = 400) {
  return page(title, `<p>${escape(reason)}</p><p><a href="${escape(back)}">Go back</a></p>`, { status, user });
}

export function signInPage() {
  return page(
    "Sign in to zpkg",
    `<p>An account lets you claim an organization, publish packages and manage them here.
       Installing public packages needs no account.</p>
     <p><a class="button" href="/login">Sign in with GitHub</a></p>
     <p class="note">We read only your public GitHub name and id.</p>`,
  );
}

export function packagesPage(user, { items, more }, offset, pageSize) {
  const rows = items.map(
    (item) => `<tr><td><a href="${packageHref(item.org, item.name)}"><code>${escape(packageName(item.org, item.name))}</code></a>
      ${item.description ? `<br><span class="note">${escape(item.description)}</span>` : ""}</td>
      <td>${item.versions}</td><td>${day(item.updated_at)}</td></tr>`,
  );
  const pages = [
    offset > 0 && `<a href="/?after=${Math.max(0, offset - pageSize)}">Newer</a>`,
    more && `<a href="/?after=${offset + pageSize}">Older</a>`,
  ].filter(Boolean);
  return page(
    "Your packages",
    rows.length
      ? `${table(["Package", "Versions", "Last change"], rows)}<p>${pages.join(" · ")}</p>`
      : `<p>None yet. <a href="/orgs">Claim an organization</a>, <a href="/tokens">create a token</a>,
         and publish your first package with <code>zed publish</code>.</p>`,
    { user },
  );
}

export function packagePage(user, found) {
  const { org, name } = found;
  const rows = found.versions.map(
    (row) => `<tr><td><code>${escape(row.version)}</code>${row.yanked ? " (withdrawn)" : ""}</td>
      <td>${day(row.received_at)}</td><td>${size(row.size)}</td><td>${row.publisher === null ? "" : escape(row.publisher)}</td>
      <td><form method="post" action="/packages/yank">${hidden({ org, name, version: row.version, yanked: row.yanked ? "no" : "yes" })}
        <button>${row.yanked ? "Restore" : "Withdraw"}</button></form></td></tr>`,
  );
  return page(
    packageName(org, name),
    `${found.description ? `<p>${escape(found.description)}</p>` : ""}
     ${/^https:\/\//.test(found.repo_url ?? "") ? `<p><a rel="noreferrer nofollow" href="${escape(found.repo_url)}">${escape(found.repo_url)}</a></p>` : ""}
     <p>Organization <a href="/orgs/${escape(org)}"><code>@${escape(org)}</code></a></p>
     ${table(["Version", "Published", "Size", "By", ""], rows)}
     <p class="note">Nobody can newly install a withdrawn version. Projects that already have it in their lockfile
       keep working. You can restore it at any time.</p>`,
    { user },
  );
}

export function orgsPage(user, orgs, proofs) {
  const rows = orgs.map(
    ({ org, role, verified_by: proof }) =>
      `<tr><td><a href="/orgs/${escape(org)}"><code>@${escape(org)}</code></a></td><td>${escape(role)}</td><td>${proofText(proof, org)}</td></tr>`,
  );
  const held = new Set(orgs.map(({ org }) => collisionKey(org)));
  // A `_` marks a GitHub account that a company manages. It cannot claim a name.
  const usable = proofs.filter(({ account }) => !account.includes("_"));
  const claimable = usable.filter(({ account }) => !held.has(account));
  const nothingLeft = usable.length
    ? "You have already claimed every name you have shown to be yours."
    : "Your company manages this GitHub account, so it cannot claim a name. You can still claim the name of a GitHub organization below.";
  return page(
    "Your organizations",
    `${rows.length ? table(["Organization", "Your role", "Ownership"], rows) : "<p>None yet.</p>"}
     <h2>Claim an organization</h2>
     <p>Every package belongs to one, such as <code>acme</code> in <code>@acme.net.http</code>.
       The name <code>acme</code> belongs to the GitHub account or organization <code>github.com/acme</code>, and nobody else can claim it.
       Names of other package registries, domain endings and a few of our own are reserved.</p>
     ${
       proofs.length
         ? claimable.map(claimForm).join("") || `<p>${nothingLeft}</p>`
         : `<p>To claim a name, first show again that the account is yours.</p>
            <p><a class="button" href="/login?to=orgs">Connect GitHub</a></p>`
     }
     <h2>Your GitHub organizations</h2>
     <p>You can claim the name of a GitHub organization that you are an owner of.</p>
     <p><a class="button" href="/login?to=github-orgs">Show my GitHub organizations</a></p>
     <p class="note">GitHub asks whether zpkg may read your organizations. We read them once and give the access back.
       If one is missing, allow zpkg for it on GitHub's page, under "Organization access".</p>`,
    { user },
  );
}

const claimForm = ({ account }) =>
  `<form method="post" action="/orgs">${hidden({ org: account })}
     <button>Claim @${escape(account)}</button> <span class="note">github.com/${escape(account)}</span></form>`;

export function orgPage(user, org, { canTransfer = false } = {}) {
  const members = org.members.map(({ login, role }) => `<tr><td>${escape(login)}</td><td>${escape(role)}</td></tr>`);
  const activity = org.activity.map(
    (row) => `<tr><td>${day(row.at)}</td><td>${escape(row.actor)}</td>
      <td>${ACTIONS[row.action] ?? escape(row.action)}${row.action.startsWith("version.") ? ` <code>${escape(row.subject)}</code>` : ""}</td></tr>`,
  );
  return page(
    `@${org.slug}`,
    `<p>Ownership: ${proofText(org.verified_by, org.slug)}</p>
     <h2>Publish from a GitHub repository</h2>
     <p>To show that a repository belongs to this organization, add this line to its file
       <code>${escape(CONTROL_FILE)}</code>:</p><pre>${escape(controlLine(org.id))}</pre>
     <h2>Members</h2>${table(["GitHub name", "Role"], members)}
     ${canTransfer ? `<p><a href="/transfers/new?org=${escape(org.slug)}">Hand this organization to somebody else</a></p>` : ""}
     <h2>Latest changes</h2>${table(["Date", "By", "Change"], activity)}`,
    { user },
  );
}

export function tokensPage(user, orgs, tokens) {
  const rows = tokens.map(
    (token) => `<tr><td>${escape(token.name)}</td>
      <td>${token.org ? `<code>@${escape(token.org)}</code>` : "all your organizations"}</td>
      <td>${escape(token.scopes.replaceAll(" ", ", "))}</td><td>${day(token.expires_at)}</td>
      <td><form method="post" action="/tokens/revoke">${hidden({ id: token.id })}<button>Revoke</button></form></td></tr>`,
  );
  return page(
    "Your tokens",
    `${rows.length ? table(["Name", "Works for", "May", "Until", ""], rows) : "<p>None yet.</p>"}
     <h2>New token</h2>
     <form method="post" action="/tokens">
       <label>Name <input name="name" required maxlength="64" placeholder="My laptop"></label>
       <label>Works for <select name="org"><option value="">All my organizations</option>
         ${orgs.map(({ org }) => `<option value="${escape(org)}">@${escape(org)}</option>`).join("")}</select></label>
       <label>Lasts <select name="days">
         ${TOKEN_DAYS.map((days) => `<option value="${days}"${days === 90 ? " selected" : ""}>${days} days</option>`).join("")}</select></label>
       <fieldset><legend>May</legend>
         <label><input type="checkbox" name="scope" value="upload" checked> Publish new versions</label>
         <label><input type="checkbox" name="scope" value="yank"> Withdraw and restore versions</label>
         <label><input type="checkbox" name="scope" value="claim"> Claim new organizations</label></fieldset>
       <button>Create token</button></form>`,
    { user },
  );
}

export function newTokenPage(user, secret) {
  return page(
    "Copy your token now",
    `<p>It is shown only once.</p><pre>${escape(secret)}</pre>
     <p>Run <code>zed auth import-token</code> and paste it. In CI, store it as a secret instead.</p>
     <p><a href="/tokens">Done</a></p>`,
    { user },
  );
}

const ACTIONS = {
  "org.claim": "claimed the organization",
  "org.give": "gave the organization to its owner",
  "org.transfer.start": "offered the organization to somebody else",
  "org.transfer.approve": "agreed to take the organization",
  "org.transfer.done": "took over the organization",
  "org.transfer.cancelled": "cancelled the transfer",
  "org.transfer.declined": "declined the transfer",
  "org.transfer.stopped": "stopped the transfer",
  "org.transfer.expired": "got no answer to the transfer in time",
  "org.transfer.void": "could no longer hand the organization over",
  "token.create": "created a token for this organization",
  "version.publish": "published",
  "version.yank": "withdrew",
  "version.unyank": "restored",
};

/** `@org.project.name`, or `org/name` for an older two-level package. */
function packageName(org, name) {
  return name.includes(".") ? `@${org}.${name}` : `${org}/${name}`;
}

export function packageHref(org, name) {
  return `/packages/${encodeURIComponent(org)}/${encodeURIComponent(name)}`;
}

function proofText(proof, org) {
  if (!proof) return "not verified";
  if (proof === "operator") return "given by the registry operator";
  const [provider, id] = proof.split(":");
  if (provider !== "github") return `verified by ${escape(proof)}`;
  // The name it had when the org was claimed. The number never changes.
  return `proved with github.com/${escape(org.replaceAll("_", "-"))} (GitHub id ${escape(id)})`;
}
export const day = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);
const size = (bytes) => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} kB` : `${(bytes / 1e6).toFixed(1)} MB`);

export function hidden(fields) {
  return Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escape(value)}">`)
    .join("");
}

export function table(heads, rows) {
  return `<div class="wide"><table><tr>${heads.map((head) => `<th>${head}</th>`).join("")}</tr>${rows.join("")}</table></div>`;
}
