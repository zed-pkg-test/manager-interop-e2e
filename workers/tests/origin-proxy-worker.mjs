import { createOriginProxy } from "../shared/origin-proxy.js";

// No hostname uses the origin proxy while Cloudflare is the only backend. It
// is here for the tests, and for whoever runs the registry on a server.
export default createOriginProxy({ label: "api.zpkg.net" });
