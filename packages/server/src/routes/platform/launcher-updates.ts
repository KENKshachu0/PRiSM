import { Hono, type Context } from "hono";
import type { AppBindings, Env } from "../../bindings.js";
import { sha256Hex } from "../../crypto.js";

const DEFAULT_REPO = "nerimoe/PRiSM";
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const UPSTREAM_TIMEOUT_MS = 25_000;

type CfCacheStorage = { default?: Cache };

type LauncherManifest = {
  version: string;
  url?: string;
  sha256: string;
  target: string;
  signature?: string;
};

function defaultCache(): Cache | null {
  const storage = (globalThis as { caches?: CfCacheStorage }).caches;
  return storage?.default ?? null;
}

function putInCache(c: Context<AppBindings>, key: Request, response: Response): void {
  const cache = defaultCache();
  if (!cache) return;
  const task = cache.put(key, response).catch(() => undefined);
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    void task;
  }
}

function resolveRepo(env: Env): string {
  const raw = env.LAUNCHER_UPDATE_REPO?.trim();
  return raw && REPO_RE.test(raw) ? raw : DEFAULT_REPO;
}

function applyMirrorPrefix(githubUrl: string, prefixRaw?: string): string {
  const prefix = prefixRaw?.trim();
  if (!prefix) return githubUrl;
  let parsed: URL;
  try {
    parsed = new URL(prefix);
  } catch {
    return githubUrl;
  }
  if (parsed.protocol !== "https:") return githubUrl;
  if (githubUrl.startsWith(prefix)) return githubUrl;
  const sep = prefix.endsWith("/") || prefix.endsWith("?") || prefix.endsWith("=") ? "" : "/";
  return `${prefix}${sep}${githubUrl}`;
}

function publicOrigin(c: Context<AppBindings>): string {
  const url = new URL(c.req.url);
  if (c.req.header("x-forwarded-proto")?.toLowerCase() === "https") {
    return `https://${url.host}`;
  }
  return url.origin;
}

async function requireLauncherNode(c: Context<AppBindings>): Promise<boolean> {
  const token = c.req.header("Authorization")?.match(/^Bearer\s+(.+)$/)?.[1]?.trim();
  if (!token) return false;
  const tokenHash = await sha256Hex(token);
  try {
    const row = await c.env.DB.prepare(
      `SELECT id FROM shop_nodes WHERE credential_hash = ? AND enabled = 1 AND kind = 'launcher'`,
    )
      .bind(tokenHash)
      .first<{ id: string }>();
    return Boolean(row?.id);
  } catch {
    return false;
  }
}

function parseManifest(raw: unknown): LauncherManifest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const version = typeof obj.version === "string" ? obj.version.trim() : "";
  const sha256 = typeof obj.sha256 === "string" ? obj.sha256.trim().toLowerCase() : "";
  const target = typeof obj.target === "string" ? obj.target.trim() : "";
  const signature = typeof obj.signature === "string" && obj.signature.trim() ? obj.signature.trim() : undefined;
  if (!SEMVER_RE.test(version) || !SHA256_RE.test(sha256) || !target) return null;
  return {
    version,
    sha256,
    target,
    ...(signature ? { signature } : {}),
  };
}

function copyBinaryHeaders(source: Headers, status: number): Headers {
  const headers = new Headers();
  headers.set("Content-Type", "application/octet-stream");
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "private, max-age=86400");
  const length = source.get("content-length");
  if (length) headers.set("Content-Length", length);
  const etag = source.get("etag");
  if (etag) headers.set("ETag", etag);
  if (status === 206) {
    const range = source.get("content-range");
    if (range) headers.set("Content-Range", range);
  }
  return headers;
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * Authenticated edge-node update relay for PRiSM Launcher.
 *
 * Machines in restricted network environments already maintain an active
 * connection to the PRiSM platform, so relaying the official release manifest
 * and executable through `/node/launcher/*` lets updates work out of the box
 * while restricting bandwidth to valid launcher node credentials.
 */
export function createLauncherUpdatesRouter(fetchImpl: FetchLike = fetch): Hono<AppBindings> {
  const router = new Hono<AppBindings>();

  router.get("/update.json", async (c) => {
    if (!await requireLauncherNode(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const repo = resolveRepo(c.env);
    const upstreamUrl = applyMirrorPrefix(
      `https://github.com/${repo}/releases/download/launcher-updates/launcher-update.json`,
      c.env.LAUNCHER_UPDATE_MIRROR_PREFIX,
    );
    const cache = defaultCache();
    const cacheKey = new Request(`https://launcher-updates.internal/manifest?u=${encodeURIComponent(upstreamUrl)}`);

    let manifest: LauncherManifest | null = null;
    if (cache) {
      const cached = await cache.match(cacheKey).catch(() => null);
      if (cached) {
        manifest = parseManifest(await cached.json().catch(() => null));
      }
    }

    if (!manifest) {
      let upstream: Response;
      try {
        upstream = await fetchImpl(upstreamUrl, {
          redirect: "follow",
          headers: { "User-Agent": "PRiSM-Platform-Relay/1.0" },
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
      } catch {
        return c.json({ error: "upstream manifest unreachable" }, 502);
      }
      if (!upstream.ok) {
        return c.json({ error: `upstream manifest error (${upstream.status})` }, 502);
      }
      const rawJson = await upstream.json().catch(() => null);
      manifest = parseManifest(rawJson);
      if (!manifest) {
        return c.json({ error: "invalid upstream manifest" }, 502);
      }
      putInCache(
        c,
        cacheKey,
        new Response(JSON.stringify(manifest), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=180",
          },
        }),
      );
    }

    const origin = publicOrigin(c);
    return c.json(
      {
        version: manifest.version,
        url: `${origin}/node/launcher/download/${manifest.version}/prism-launcher.exe`,
        sha256: manifest.sha256,
        target: manifest.target,
        ...(manifest.signature ? { signature: manifest.signature } : {}),
      },
      200,
      { "Cache-Control": "private, max-age=60" },
    );
  });

  router.get("/download/:version/prism-launcher.exe", async (c) => {
    if (!await requireLauncherNode(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const version = c.req.param("version")?.trim() ?? "";
    if (!SEMVER_RE.test(version)) {
      return c.json({ error: "invalid version" }, 400);
    }
    const repo = resolveRepo(c.env);
    const upstreamUrl = applyMirrorPrefix(
      `https://github.com/${repo}/releases/download/launcher-v${version}/prism-launcher.exe`,
      c.env.LAUNCHER_UPDATE_MIRROR_PREFIX,
    );

    const range = c.req.header("range");
    const ifRange = c.req.header("if-range");
    const cache = defaultCache();
    const cacheKey = new Request(`https://launcher-updates.internal/bin/${version}?u=${encodeURIComponent(upstreamUrl)}`);

    if (!range && cache) {
      const cached = await cache.match(cacheKey).catch(() => null);
      if (cached && cached.status === 200) {
        return new Response(cached.body, {
          status: 200,
          headers: copyBinaryHeaders(cached.headers, 200),
        });
      }
    }

    const upstreamReqHeaders = new Headers({
      "User-Agent": "PRiSM-Platform-Relay/1.0",
    });
    if (range) upstreamReqHeaders.set("Range", range);
    if (ifRange) upstreamReqHeaders.set("If-Range", ifRange);

    let upstream: Response;
    try {
      upstream = await fetchImpl(upstreamUrl, {
        redirect: "follow",
        headers: upstreamReqHeaders,
      });
    } catch {
      return c.json({ error: "upstream binary unreachable" }, 502);
    }

    if (upstream.status === 416 && range) {
      const headers = new Headers();
      const contentRange = upstream.headers.get("content-range");
      if (contentRange) headers.set("Content-Range", contentRange);
      return new Response(null, { status: 416, headers });
    }
    if (upstream.status !== 200 && upstream.status !== 206) {
      return c.json({ error: `upstream binary error (${upstream.status})` }, 502);
    }

    if (!range && upstream.status === 200 && cache && upstream.body) {
      const cloned = upstream.clone();
      const cacheHeaders = new Headers();
      cacheHeaders.set("Content-Type", "application/octet-stream");
      cacheHeaders.set("Cache-Control", "public, max-age=86400, immutable");
      const length = upstream.headers.get("content-length");
      if (length) cacheHeaders.set("Content-Length", length);
      const etag = upstream.headers.get("etag");
      if (etag) cacheHeaders.set("ETag", etag);
      putInCache(c, cacheKey, new Response(cloned.body, { status: 200, headers: cacheHeaders }));
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: copyBinaryHeaders(upstream.headers, upstream.status),
    });
  });

  return router;
}

export const launcherUpdatesRouter = createLauncherUpdatesRouter();
