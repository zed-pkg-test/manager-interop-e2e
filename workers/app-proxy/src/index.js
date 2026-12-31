/**
 * app.zpkg.net: the website where people manage their packages. The accounts
 * Worker is the website; this one only holds the address.
 */
export default {
  async fetch(request, env) {
    const answer = await env.ACCOUNTS.fetch(request);
    const labelled = new Response(answer.body, answer);
    labelled.headers.set("x-zed-edge", "app.zpkg.net");
    return labelled;
  },
};
