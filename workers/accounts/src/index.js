/**
 * app.zpkg.net: sign in with GitHub, then manage packages, organizations and
 * tokens. auth.zpkg.net is the older address and only leads here.
 *
 * There are no passwords. Signing in asks GitHub for no permissions at all:
 * only the public profile's permanent id is used, and its access token is
 * given back as soon as that id is read. Somebody who wants to claim the name of
 * a GitHub organization also lets us read, once, which ones they own.
 *
 * This Worker cannot write packages. It asks the registry Worker, which
 * decides for itself whether the person may.
 */

import {
  accountOverview,
  createSession,
  createToken,
  endSession,
  freshProofs,
  memberRole,
  orgOfUser,
  packageOfUser,
  PACKAGES_PER_PAGE,
  packagesOfUser,
  randomSecret,
  revokeToken,
  saveGithubOrgs,
  SESSION_SECONDS,
  sessionUser,
  sha256Text,
  signIn,
} from "../../shared/registry-db.js";
import { isLevel, isPackageCoordinate } from "../../shared/package-segment.js";
import { finishTransfers, holdTransfers, noticesFor, signedInWithin } from "../../shared/org-transfers.js";
import { asOurApp, githubHeaders, githubJson, isAccount } from "./github.js";
import {
  newTokenPage,
  orgPage,
  orgsPage,
  packageHref,
  packagePage,
  packagesPage,
  page,
  problem,
  redirect,
  signInPage,
  tokensPage,
} from "./pages.js";
import * as transfers from "./transfers.js";

const SESSION_COOKIE = "__Host-zpkg_session";
const LOGIN_COOKIE = "__Host-zpkg_login";
const LOGIN_SECONDS = 600;
const MAX_FORM_BYTES = 4096;
const MAX_GITHUB_ORG_PAGES = 3;
/** Where a sign-in may lead: `/login?to=...`. */
const SIGN_IN_TARGETS = { orgs: "/orgs", "github-orgs": "/orgs", transfers: "/transfers" };
/** How long ago somebody may have signed in to give away or take over an org. */
const RECENT_SECONDS = 600;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Handing over orgs is off unless this says so. Off also holds transfers that are under way. */
const transfersOn = (env) => env.TRANSFERS_ENABLED === "true";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.origin !== env.PUBLIC_URL) return toSite(url, env);
    const route = findRoute(request.method, url.pathname);
    if (!route) return page("Not found", "<p>There is nothing here.</p>", { status: 404 });
    // Browsers send Origin on every form post, so this stops another site
    // from posting with the visitor's cookie.
    if (request.method === "POST" && request.headers.get("origin") !== env.PUBLIC_URL) {
      return page("Refused", "<p>This form was sent from another site.</p>", { status: 403 });
    }
    try {
      const user = await sessionUser(env.DB, readCookie(request, SESSION_COOKIE));
      if (route.signedIn && !user) return redirect("/");
      if (route.transfers && !transfersOn(env)) return notYours(user);
      if (user && transfersOn(env)) user.notices = await noticesFor(env.DB, user.id);
      return await route.handler({ request, env, url, user, params: route.params });
    } catch (error) {
      console.error("accounts request failed", error);
      return page("Try again shortly", "<p>Something went wrong on our side.</p>", { status: 503 });
    }
  },

  async scheduled(event, env) {
    if (!transfersOn(env)) return holdTransfers(env.DB);
    console.log(`${await finishTransfers(env.DB)} orgs changed hands`);
  },
};

/**
 * GitHub returns to the address registered with it, which is on the older
 * host. Only its two values go along: `code` is useless without the cookie
 * that app.zpkg.net set when the sign-in began.
 */
function toSite(url, env) {
  const values = ["code", "state"].map((name) => url.searchParams.get(name) ?? "");
  if (url.pathname === "/callback" && values.every((value) => /^[\w-]{1,256}$/.test(value))) {
    return redirect(`${env.PUBLIC_URL}/callback?code=${values[0]}&state=${values[1]}`);
  }
  return redirect(`${env.PUBLIC_URL}/`);
}

const OPEN = { "GET /": home, "GET /login": login, "GET /callback": callback, "POST /logout": logout };
const SIGNED_IN = {
  "GET /orgs": orgs,
  "POST /orgs": claimOrg,
  "GET /tokens": tokens,
  "POST /tokens": newToken,
  "POST /tokens/revoke": dropToken,
  "POST /packages/yank": yank,
};
const TRANSFERS = {
  "GET /transfers": transfers.list,
  "GET /transfers/new": transfers.name,
  "POST /transfers/check": transfers.confirm,
  "POST /transfers": transfers.start,
  "POST /transfers/approve": transfers.approve,
  "POST /transfers/end": transfers.end,
};

const transferRoute = (handler, params) => ({
  signedIn: true,
  transfers: true,
  params,
  handler: async (context) =>
    handler({
      ...context,
      form: context.request.method === "POST" ? await readForm(context.request) : null,
      recent: () => signedInWithin(context.env.DB, readCookie(context.request, SESSION_COOKIE), RECENT_SECONDS),
    }),
});

function findRoute(method, pathname) {
  const key = `${method} ${pathname}`;
  if (Object.hasOwn(OPEN, key)) return { handler: OPEN[key], signedIn: false };
  if (Object.hasOwn(SIGNED_IN, key)) return { handler: SIGNED_IN[key], signedIn: true };
  if (Object.hasOwn(TRANSFERS, key)) return transferRoute(TRANSFERS[key]);
  if (method !== "GET") return null;
  const [, area, org, name, ...rest] = pathname.split("/");
  if (rest.length > 0) return null;
  if (area === "orgs" && name === undefined && isLevel(org)) {
    return { handler: oneOrg, signedIn: true, params: { org } };
  }
  if (area === "transfers" && name === undefined && UUID.test(org)) return transferRoute(transfers.show, { id: org });
  if (area === "packages" && isPackageCoordinate(org, name)) {
    return { handler: onePackage, signedIn: true, params: { org, name } };
  }
  return null;
}

async function home({ env, url, user }) {
  if (!user) return signInPage();
  const after = Number(url.searchParams.get("after"));
  const offset = Number.isInteger(after) && after > 0 && after <= 100000 ? after : 0;
  return packagesPage(user, await packagesOfUser(env.DB, user.id, offset), offset, PACKAGES_PER_PAGE);
}

async function onePackage({ env, user, params }) {
  const found = await packageOfUser(env.DB, user.id, params.org, params.name);
  return found ? packagePage(user, found) : notYours(user);
}

async function yank({ request, env, user }) {
  const form = await readForm(request);
  const [org, name, version, yanked] = ["org", "name", "version", "yanked"].map((field) => form?.get(field));
  if (!isPackageCoordinate(org, name) || !["yes", "no"].includes(yanked)) return notYours(user);
  const { status, body } = await askRegistry(env, "/yank", { userId: user.id, org, name, version, yanked: yanked === "yes" });
  if (status === 200) return redirect(packageHref(org, name));
  if (status === 403 || status === 404) return notYours(user);
  return problem("Nothing was changed", body.detail ?? "Try again shortly.", packageHref(org, name), user, status);
}

async function orgs({ env, user }) {
  const [{ orgs: held }, proofs] = await Promise.all([
    accountOverview(env.DB, user.id),
    freshProofs(env.DB, user.id),
  ]);
  return orgsPage(user, held, proofs);
}

async function oneOrg({ env, user, params }) {
  const found = await orgOfUser(env.DB, user.id, params.org);
  if (!found) return notYours(user);
  const canTransfer = transfersOn(env) && (await memberRole(env.DB, user.id, params.org)) === "owner";
  return orgPage(user, found, { canTransfer });
}

async function claimOrg({ request, env, user }) {
  const org = String((await readForm(request))?.get("org") ?? "").trim().replace(/^@/, "");
  const { status, body } = await askRegistry(env, "/claim", { userId: user.id, org });
  if (status === 200 || status === 201) return redirect(`/orgs/${encodeURIComponent(body.slug)}`);
  return problem("The organization was not claimed", body.detail ?? "Try again shortly.", "/orgs", user, status);
}

async function askRegistry(env, path, question) {
  const response = await env.REGISTRY.fetch(`https://registry.zpkg.net${path}`, {
    method: "POST",
    body: JSON.stringify(question),
  });
  return { status: response.status, body: await response.json() };
}

/** The same answer for what is missing and for what belongs to someone else. */
function notYours(user) {
  return problem("Not found", "It does not exist, or it belongs to an organization that you are not in.", "/", user, 404);
}

async function login({ env, url }) {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return page("Sign-in is not set up yet", "<p>Installing packages works without an account.</p>", { status: 503 });
  }
  const state = randomSecret();
  const verifier = randomSecret();
  const wanted = url.searchParams.get("to") ?? "";
  const to = Object.hasOwn(SIGN_IN_TARGETS, wanted) ? wanted : "";
  const target = new URL("https://github.com/login/oauth/authorize");
  target.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: env.CALLBACK_URL,
    state,
    code_challenge: hexToBase64Url(await sha256Text(verifier)),
    code_challenge_method: "S256",
    ...(to === "github-orgs" && { scope: "read:org" }),
  }).toString();
  return redirect(target.href, [cookie(LOGIN_COOKIE, `${state}.${verifier}.${to}`, LOGIN_SECONDS)]);
}

async function callback({ request, env, url }) {
  const [state, verifier, to] = (readCookie(request, LOGIN_COOKIE) ?? "").split(".");
  const code = url.searchParams.get("code");
  const clear = cookie(LOGIN_COOKIE, "", 0);
  if (!state || !verifier || !code || url.searchParams.get("state") !== state) {
    return page("Sign-in did not finish", '<p>It expired or was cancelled. <a href="/login">Start again</a>.</p>', { status: 400, cookies: [clear] });
  }
  const token = await githubToken(env, code, verifier);
  if (!token) return unconfirmed(clear);
  try {
    return await finishSignIn(env, token, to, clear);
  } finally {
    // GitHub remembers what a person allowed and would put it in the token of
    // every later sign-in, so permission to read organizations ends here too.
    await giveBack(env, token, to === "github-orgs" ? "grant" : "token");
  }
}

const unconfirmed = (clear) =>
  page("GitHub did not confirm the sign-in", '<p><a href="/login">Start again</a>.</p>', { status: 502, cookies: [clear] });

async function finishSignIn(env, token, to, clear) {
  const profile = await githubProfile(token);
  if (!profile) return unconfirmed(clear);
  const userId = await signIn(env.DB, { provider: "github", subject: String(profile.id), login: profile.login });
  if (!userId) return page("This account is disabled", "<p>Contact the registry operator.</p>", { status: 403, cookies: [clear] });
  if (to === "github-orgs") {
    const owned = await githubOrgsOwned(token);
    if (!owned) {
      return page(
        "GitHub did not show your organizations",
        '<p>Nothing was changed. <a href="/login?to=github-orgs">Try again</a>, and allow zpkg to read them.</p>',
        { status: 502, cookies: [clear] },
      );
    }
    await saveGithubOrgs(env.DB, userId, String(profile.id), owned);
  }
  const session = await createSession(env.DB, userId);
  return redirect(SIGN_IN_TARGETS[to] ?? "/", [clear, cookie(SESSION_COOKIE, session, SESSION_SECONDS)]);
}

async function githubToken(env, code, verifier) {
  const exchanged = await githubJson("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      code_verifier: verifier,
      redirect_uri: env.CALLBACK_URL,
    }),
  });
  return typeof exchanged?.access_token === "string" ? exchanged.access_token : null;
}

async function githubProfile(token) {
  const profile = await githubJson("https://api.github.com/user", { headers: githubHeaders(`Bearer ${token}`) });
  return isAccount(profile) ? profile : null;
}

/** The organizations this person is an owner of, or null when GitHub does not say. */
async function githubOrgsOwned(token) {
  const owned = [];
  for (let number = 1; number <= MAX_GITHUB_ORG_PAGES; number += 1) {
    const memberships = await githubJson(
      `https://api.github.com/user/memberships/orgs?state=active&per_page=100&page=${number}`,
      { headers: githubHeaders(`Bearer ${token}`) },
    );
    if (!Array.isArray(memberships)) return null;
    for (const { state, role, organization } of memberships) {
      // GitHub calls an owner "admin".
      if (state === "active" && role === "admin" && isAccount(organization)) owned.push(organization);
    }
    if (memberships.length < 100) break;
  }
  return owned;
}

/**
 * End this access token, or with "grant" everything the person allowed us. We
 * never use it again, so nobody else should be able to. It is no error if this fails.
 */
async function giveBack(env, token, what) {
  await githubJson(`https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/${what}`, {
    method: "DELETE",
    headers: asOurApp(env),
    body: JSON.stringify({ access_token: token }),
  });
}

async function logout({ request, env }) {
  const session = readCookie(request, SESSION_COOKIE);
  if (session) await endSession(env.DB, session);
  return redirect("/", [cookie(SESSION_COOKIE, "", 0)]);
}

async function tokens({ env, user }) {
  const overview = await accountOverview(env.DB, user.id);
  return tokensPage(user, overview.orgs, overview.tokens);
}

async function newToken({ request, env, user }) {
  const form = await readForm(request);
  const result = await createToken(env.DB, user.id, {
    name: form?.get("name") ?? "",
    org: form?.get("org") || null,
    days: Number(form?.get("days")),
    scopes: form?.getAll("scope") ?? [],
  });
  if (result.error) {
    const reason = {
      invalid_name: "Give the token a name of up to 64 characters.",
      invalid_expiry: "Choose how long the token lasts.",
      invalid_scope: "Choose what the token may do.",
      claim_needs_all_orgs: "Only a token for all your organizations can claim a new one.",
      not_a_member: "You do not belong to that organization.",
      too_many_tokens: "You have too many active tokens. Revoke one first.",
    }[result.error];
    return problem("The token was not created", reason, "/tokens", user);
  }
  return newTokenPage(user, result.secret);
}

async function dropToken({ request, env, user }) {
  await revokeToken(env.DB, user.id, (await readForm(request))?.get("id") ?? "");
  return redirect("/tokens");
}

async function readForm(request) {
  const length = Number(request.headers.get("content-length") ?? NaN);
  if (!(length <= MAX_FORM_BYTES)) return null;
  const form = await request.formData().catch(() => null);
  // No form of ours sends a file.
  return form && [...form.values()].every((value) => typeof value === "string") ? form : null;
}

function readCookie(request, name) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || null;
  }
  return null;
}

function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function hexToBase64Url(hex) {
  const bytes = hex.match(/../g).map((pair) => Number.parseInt(pair, 16));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
