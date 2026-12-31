import { classifyRegistryRequest, REGISTRY_ACTION } from "../../shared/github-fallback.js";

const REGISTRY = "https://registry.zpkg.net";

/**
 * api.zpkg.net answers the registry's routes and nothing else. The registry
 * Worker handles them over a service binding, so a token never leaves our own
 * Workers and every rule, limit and answer is the same on both names.
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { action } = classifyRegistryRequest(request.method, url.pathname);
    if (action === REGISTRY_ACTION.DENY_ROUTE) {
      return answer(404, "not_registry_route", "this address answers only the registry's own routes");
    }
    let response;
    try {
      response = await env.REGISTRY.fetch(new Request(`${REGISTRY}${url.pathname}${url.search}`, request));
    } catch (error) {
      console.error("the registry Worker did not answer", error);
      return answer(503, "registry_unavailable", "try again shortly", { "retry-after": "30" });
    }
    const labelled = new Response(response.body, response);
    labelled.headers.set("x-zed-edge", "api.zpkg.net");
    return labelled;
  },
};

function answer(status, error, message, extraHeaders = {}) {
  return Response.json(
    { ok: false, error, message },
    {
      status,
      headers: {
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-zed-edge": "api.zpkg.net",
        ...extraHeaders,
      },
    },
  );
}
