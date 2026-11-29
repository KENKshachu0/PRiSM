import { z } from "zod";
import type { D1DatabaseLike } from "@prism/adapter-d1";

export const SHOP_MODEL_KEY = "ai.model";
export const shopModelSchema = z.object({
  endpoint: z.string().url().max(2000).refine(value => {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash
      && !/^(localhost|.*\.local|.*\.internal|[\d.]+|\[.*\])$/i.test(u.hostname);
  }),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().trim().min(1).max(4000),
});
export async function readShopModel(db: D1DatabaseLike, shopId: string) {
  const row = await db.prepare("SELECT value_json FROM app_settings WHERE shop_id=? AND key=?").bind(shopId, SHOP_MODEL_KEY).first<{ value_json: string }>();
  return row ? shopModelSchema.parse(JSON.parse(row.value_json)) : null;
}

export type ShopModel = z.infer<typeof shopModelSchema>;
export type ModelMessage = { role: "system" | "user" | "assistant"; content: string | Array<
  { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }
> };

/** Shared shop-level Chat Completions transport. Credentials never reach player clients. */
export async function completeShopModel(config: ShopModel, messages: ModelMessage[]) {
  const response = await fetch(config.endpoint, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(45000),
    headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({ model: config.model, temperature: 0, max_tokens: 500, messages }),
  });
  if (!response.ok) throw new Error("Model request failed");
  const data = await response.json() as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("Model returned no text");
  return content;
}
