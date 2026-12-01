import { Hono, type MiddlewareHandler } from "hono";
import type { AppBindings } from "../bindings.js";
import { machineRelayPath, nodeRelayPath } from "../gateway/relay-path.js";

const STATIC_FILE_EXTENSION =
  /\.(?:js|mjs|cjs|css|map|wasm|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|json|txt|xml|webmanifest)$/i;

/** Concrete static files must return 404 when absent rather than SPA-falling back to index.html. */
export function isStaticFilePath(path: string): boolean {
  return path.startsWith("/assets/") || STATIC_FILE_EXTENSION.test(path);
}

export function isAssetEligiblePath(path: string): boolean {
  return (
    !path.startsWith("/api/") &&
    path !== "/mcp" &&
    !path.startsWith("/mcp/") &&
    !path.startsWith("/oauth/mcp/") &&
    !path.startsWith("/rpc") &&
    // Relay upgrades are GETs, so without this they are served as static assets
    // and the WebSocket handshake never happens.
    !path.startsWith(machineRelayPath) &&
    !path.startsWith(nodeRelayPath) &&
    // A bot's connection upgrade is a GET too, at one fixed path.
    !path.startsWith("/integration/") &&
    !path.startsWith("/.well-known/") &&
    !path.startsWith("/callback") &&
    !path.startsWith("/__prism_deploy") &&
    !path.startsWith("/health") &&
    !path.startsWith("/version") &&
    !/^\/t\/[^/]+\/[^/]+/.test(path)
  );
}

/**
 * Fetches a static asset and performs SPA HTML fallback only for non-file routes.
 * Missing hashed chunks under `/assets/*` always return 404 with `Cache-Control: no-store`
 * so deploy rollouts can never poison caches with `200 text/html` for a JS/CSS URL.
 */
export async function fetchWebAsset(
  assets: Fetcher,
  request: Request,
  options: { spaFallback?: boolean } = {},
): Promise<Response> {
  const spaFallback = options.spaFallback ?? true;
  const url = new URL(request.url);
  const response = await assets.fetch(request);
  if (response.status !== 404) {
    return response;
  }

  if (isStaticFilePath(url.pathname)) {
    return new Response("Not Found", {
      status: 404,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  if (spaFallback && (request.method === "GET" || request.method === "HEAD")) {
    const accept = request.headers.get("accept") || "";
    if (accept.includes("text/html")) {
      const rootRequest = new Request(new URL("/", request.url), request);
      return assets.fetch(rootRequest);
    }
  }

  return response;
}

export function serveWebAssets(options: { spaFallback?: boolean } = {}): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    const assets = c.env.ASSETS;
    if (!assets) {
      await next();
      return;
    }

    const method = c.req.method;
    if (method !== "GET" && method !== "HEAD") {
      await next();
      return;
    }

    const deployPhase = c.env.PRISM_DEPLOY_PHASE;
    if (deployPhase === "maintenance" || deployPhase === "verify") {
      await next();
      return;
    }

    const url = new URL(c.req.url);
    if (!isAssetEligiblePath(url.pathname)) {
      await next();
      return;
    }

    return fetchWebAsset(assets, c.req.raw, options);
  };
}

export const webAssetsRouter = new Hono<AppBindings>();

webAssetsRouter.get("*", async (c) => {
  const assets = c.env.ASSETS;
  if (!assets) {
    return new Response(null, { status: 404 });
  }

  const deployPhase = c.env.PRISM_DEPLOY_PHASE;
  if (deployPhase === "maintenance" || deployPhase === "verify") {
    return new Response(null, { status: 503 });
  }

  const url = new URL(c.req.url);
  if (!isAssetEligiblePath(url.pathname)) {
    return new Response(null, { status: 404 });
  }

  return fetchWebAsset(assets, c.req.raw);
});
