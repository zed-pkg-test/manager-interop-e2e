import { edgePublishEnabled, setYanked } from "../../shared/edge-publish.js";
import { jsonResponse } from "../../shared/github-fallback.js";
import { isPackageCoordinate } from "../../shared/package-segment.js";
import { isActiveUser } from "../../shared/registry-db.js";
import { claimFor, edgeIsBackend } from "./edge-backend.js";

/**
 * What app.zpkg.net may ask of the registry for a signed-in person.
 *
 * This is a named entry point: no address on the internet leads here, only
 * the service binding of the accounts Worker. That Worker has checked the
 * session and vouches for `userId`. Whether this person may act for the org
 * is still decided here, by the same code as for a token.
 */
export const site = {
  async fetch(request, env) {
    if (!edgePublishEnabled(env) || !edgeIsBackend(env)) {
      return jsonResponse({ error: "registry_unavailable", detail: "changes are switched off" }, 503);
    }
    const { userId, org, name, version, yanked } = await request.json();
    if (typeof userId !== "string" || !(await isActiveUser(env.DB, userId))) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }
    switch (new URL(request.url).pathname) {
      case "/claim":
        return claimFor(userId, org, env);
      case "/yank": {
        if (!isPackageCoordinate(org, name) || typeof version !== "string") {
          return jsonResponse({ error: "not_found", detail: "no such version" }, 404);
        }
        const principal = { userId, tokenOrg: null, scopes: ["yank"] };
        const result = await setYanked(principal, env, { org, name, version }, yanked);
        return jsonResponse(result.body, result.status);
      }
      default:
        return jsonResponse({ error: "not_found" }, 404);
    }
  },
};
