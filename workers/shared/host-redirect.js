/**
 * A hostname that only sends people somewhere else.
 *
 * Neither the path nor the query is passed on: an old link can carry a return
 * address or a sign-in code, and nothing here can tell whether it is safe.
 * The redirect is temporary, because browsers remember a permanent one.
 */
export function createHostRedirect({ label, location }) {
  return {
    async fetch(request) {
      const headers = {
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "strict-transport-security": "max-age=31536000",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex, nofollow",
        "x-zed-edge": label,
      };
      if (request.method !== "GET" && request.method !== "HEAD") {
        return Response.json({ ok: false, code: "method_not_allowed" }, { status: 405, headers: { ...headers, allow: "GET, HEAD" } });
      }
      return new Response(null, { status: 302, headers: { ...headers, location } });
    },
  };
}
