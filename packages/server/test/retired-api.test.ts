import { expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import type { Env } from "../src/bindings.js";

it("returns 404 for retired single-store, RPC and versionless aliases", async () => {
  const app = createApp();
  for (const path of ["/api/me", "/api/v1/player/me", "/player/me", "/rpc/player/me", "/api/v1/setup/status"]) {
    const response = await app.request(path, {}, {} as Env);
    expect(response.status).toBe(404);
    expect(response.headers.get("deprecation")).toBeNull();
  }
});
