import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { D1BoundStatementLike, D1DatabaseLike, SqlValue } from "@prism/adapter-d1";
import type { AppBindings, Env } from "../src/bindings.js";
import { sha256Hex } from "../src/crypto.js";
import { deviceEventSchema } from "@prism/storage-sql";
import { createLauncherUpdatesRouter } from "../src/routes/platform/launcher-updates.js";

class SqliteD1 implements D1DatabaseLike {
  constructor(private readonly sqlite: Database) {}
  prepare(sql: string) {
    const db = this.sqlite;
    return {
      bind(...values: SqlValue[]) {
        return {
          async first<T = unknown>() {
            return (db.query(sql).get(...values) as T | null) ?? null;
          },
          async all<T = unknown>() {
            return { results: db.query(sql).all(...values) as T[] };
          },
          async run() {
            const result = db.run(sql, values);
            return { meta: { changes: result.changes } };
          },
        };
      },
    };
  }
  async batch(statements: readonly D1BoundStatementLike[]) {
    const results = [];
    for (const stmt of statements) results.push(await stmt.run());
    return results;
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

async function setupRelayFixture(fetchImpl: FetchLike, extraEnv: Partial<Env> = {}) {
  const sqlite = new Database(":memory:");
  for (const statement of deviceEventSchema) sqlite.exec(statement);

  const launcherToken = "prism_ln_valid_token";
  const iotToken = "prism_iot_valid_token";
  const disabledToken = "prism_ln_disabled_token";

  sqlite.run(
    `INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at)
     VALUES ('shop-1','ln-1','launcher','PC-1 Launcher',1,'ln_chan1',?,'{}','2026-01-01','2026-01-01')`,
    [await sha256Hex(launcherToken)],
  );
  sqlite.run(
    `INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at)
     VALUES ('shop-1','iot-1','iot','IoT-1',1,'iot_chan1',?,'{}','2026-01-01','2026-01-01')`,
    [await sha256Hex(iotToken)],
  );
  sqlite.run(
    `INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at)
     VALUES ('shop-1','ln-off','launcher','Disabled Launcher',0,'ln_chan2',?,'{}','2026-01-01','2026-01-01')`,
    [await sha256Hex(disabledToken)],
  );

  const app = new Hono<AppBindings>();
  app.route("/node/launcher", createLauncherUpdatesRouter(fetchImpl));
  const env = {
    DB: new SqliteD1(sqlite),
    APP_ORIGIN: "https://prism.example",
    ...extraEnv,
  } as unknown as Env;

  return { app, env, launcherToken, iotToken, disabledToken };
}

describe("Platform launcher update relay (/node/launcher/*)", () => {
  it("authenticates launcher tokens, rewrites manifest URLs, preserves signatures, and applies server mirror prefix", async () => {
    const upstreamCalls: Array<{ url: string; headers: Headers }> = [];
    const sha = "a".repeat(64);
    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      upstreamCalls.push({ url, headers: new Headers(init?.headers) });
      return new Response(
        JSON.stringify({
          version: "0.3.8",
          url: "https://github.com/nerimoe/PRiSM/releases/download/launcher-v0.3.8/prism-launcher.exe",
          sha256: sha,
          target: "x86_64-pc-windows-msvc",
          signature: "sig-hex-123",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const { app, env, launcherToken, iotToken, disabledToken } = await setupRelayFixture(mockFetch);

    // Rejects missing, invalid, disabled, and non-launcher tokens.
    expect((await app.fetch(new Request("https://prism.example/node/launcher/update.json"), env)).status).toBe(401);
    expect(
      (
        await app.fetch(
          new Request("https://prism.example/node/launcher/update.json", {
            headers: { Authorization: "Bearer wrong-token" },
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await app.fetch(
          new Request("https://prism.example/node/launcher/update.json", {
            headers: { Authorization: `Bearer ${iotToken}` },
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await app.fetch(
          new Request("https://prism.example/node/launcher/update.json", {
            headers: { Authorization: `Bearer ${disabledToken}` },
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect(upstreamCalls).toHaveLength(0);

    // Valid launcher token fetches manifest and rewrites URL to platform relay endpoint.
    const res = await app.fetch(
      new Request("https://prism.example/node/launcher/update.json", {
        headers: { Authorization: `Bearer ${launcherToken}` },
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(upstreamCalls[0]?.url).toBe(
      "https://github.com/nerimoe/PRiSM/releases/download/launcher-updates/launcher-update.json",
    );
    expect((await res.json()) as Record<string, unknown>).toEqual({
      version: "0.3.8",
      url: "https://prism.example/node/launcher/download/0.3.8/prism-launcher.exe",
      sha256: sha,
      target: "x86_64-pc-windows-msvc",
      signature: "sig-hex-123",
    });

    // Server-side mirror prefix + x-forwarded-proto handling.
    const mirrorEnv = {
      ...env,
      LAUNCHER_UPDATE_REPO: "custom-org/PRiSM",
      LAUNCHER_UPDATE_MIRROR_PREFIX: "https://ghproxy.example",
    } as Env;
    const mirrorRes = await app.fetch(
      new Request("http://internal.worker/node/launcher/update.json", {
        headers: {
          Authorization: `Bearer ${launcherToken}`,
          "x-forwarded-proto": "https",
        },
      }),
      mirrorEnv,
    );
    expect(mirrorRes.status).toBe(200);
    expect(upstreamCalls[1]?.url).toBe(
      "https://ghproxy.example/https://github.com/custom-org/PRiSM/releases/download/launcher-updates/launcher-update.json",
    );
    expect(await mirrorRes.json()).toMatchObject({
      url: "https://internal.worker/node/launcher/download/0.3.8/prism-launcher.exe",
    });
  });

  it("returns 502 when upstream manifest fails or is malformed", async () => {
    let mode: "status500" | "throw" | "badjson" = "status500";
    const mockFetch: FetchLike = async () => {
      if (mode === "throw") throw new Error("network down");
      if (mode === "badjson") {
        return new Response(JSON.stringify({ version: "bad", sha256: "short", target: "" }), { status: 200 });
      }
      return new Response("upstream error", { status: 500 });
    };
    const { app, env, launcherToken } = await setupRelayFixture(mockFetch);

    for (const m of ["status500", "throw", "badjson"] as const) {
      mode = m;
      const res = await app.fetch(
        new Request("https://prism.example/node/launcher/update.json", {
          headers: { Authorization: `Bearer ${launcherToken}` },
        }),
        env,
      );
      expect(res.status).toBe(502);
    }
  });

  it("validates version format, enforces auth, and streams full and Range binary downloads", async () => {
    const fullBinary = new Uint8Array([0x4d, 0x5a, 1, 2, 3, 4, 5, 6, 7, 8]);
    const upstreamCalls: Array<{ url: string; range: string | null; ifRange: string | null }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const range = headers.get("range");
      const ifRange = headers.get("if-range");
      upstreamCalls.push({ url, range, ifRange });
      if (url.includes("0.9.9")) {
        return new Response("not found", { status: 404 });
      }
      if (range === "bytes=4-") {
        return new Response(fullBinary.slice(4), {
          status: 206,
          headers: {
            "Content-Length": String(fullBinary.length - 4),
            "Content-Range": `bytes 4-${fullBinary.length - 1}/${fullBinary.length}`,
            ETag: '"v038-etag"',
          },
        });
      }
      return new Response(fullBinary, {
        status: 200,
        headers: {
          "Content-Length": String(fullBinary.length),
          ETag: '"v038-etag"',
        },
      });
    };

    const { app, env, launcherToken } = await setupRelayFixture(mockFetch);

    // Unauthorized
    expect(
      (await app.fetch(new Request("https://prism.example/node/launcher/download/0.3.8/prism-launcher.exe"), env))
        .status,
    ).toBe(401);

    // Invalid versions
    for (const bad of ["v0.3.8", "latest", "1.2", "0.3.8-beta"]) {
      const res = await app.fetch(
        new Request(`https://prism.example/node/launcher/download/${bad}/prism-launcher.exe`, {
          headers: { Authorization: `Bearer ${launcherToken}` },
        }),
        env,
      );
      expect(res.status).toBe(400);
    }

    // Full 200 stream
    const fullRes = await app.fetch(
      new Request("https://prism.example/node/launcher/download/0.3.8/prism-launcher.exe", {
        headers: { Authorization: `Bearer ${launcherToken}` },
      }),
      env,
    );
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(fullRes.headers.get("accept-ranges")).toBe("bytes");
    expect(fullRes.headers.get("etag")).toBe('"v038-etag"');
    expect(new Uint8Array(await fullRes.arrayBuffer())).toEqual(fullBinary);

    // Range 206 stream with forwarded Range and If-Range
    const rangeRes = await app.fetch(
      new Request("https://prism.example/node/launcher/download/0.3.8/prism-launcher.exe", {
        headers: {
          Authorization: `Bearer ${launcherToken}`,
          Range: "bytes=4-",
          "If-Range": '"v038-etag"',
        },
      }),
      env,
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 4-${fullBinary.length - 1}/${fullBinary.length}`);
    expect(rangeRes.headers.get("etag")).toBe('"v038-etag"');
    expect(new Uint8Array(await rangeRes.arrayBuffer())).toEqual(fullBinary.slice(4));
    expect(upstreamCalls[1]).toEqual({
      url: "https://github.com/nerimoe/PRiSM/releases/download/launcher-v0.3.8/prism-launcher.exe",
      range: "bytes=4-",
      ifRange: '"v038-etag"',
    });

    // Upstream 404 maps to 502
    const errRes = await app.fetch(
      new Request("https://prism.example/node/launcher/download/0.9.9/prism-launcher.exe", {
        headers: { Authorization: `Bearer ${launcherToken}` },
      }),
      env,
    );
    expect(errRes.status).toBe(502);
  });
});
