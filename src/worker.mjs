// Top-level Worker entry: human viewer routes go to the viewer, everything
// else to the MCP/OAuth entry (src/index.mjs). Kept separate so the MCP
// entry stays untouched by viewer work.
import board from "./index.mjs";
import { handleViewer, isViewerPath } from "./viewer.mjs";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (isViewerPath(url.pathname)) {
      // Same canonical-origin rule as the MCP entry, so workers.dev or
      // preview URLs cannot bypass Cloudflare Access.
      if (!env.PUBLIC_ORIGIN || url.origin !== env.PUBLIC_ORIGIN || url.protocol !== "https:") {
        return new Response("Unknown origin", { status: 404 });
      }
      return handleViewer(request, env);
    }
    return board.fetch(request, env, ctx);
  }
};
