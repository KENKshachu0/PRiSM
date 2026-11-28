import { z } from "zod";
import type { D1DatabaseLike } from "@prism/adapter-d1";

export const rechargeChannelsSchema = z.array(z.object({
  label: z.string().trim().min(1).max(80),
  url: z.string().trim().url().max(2000).refine(value => /^https?:\/\//i.test(value)),
})).max(20);
export type RechargeChannel = z.infer<typeof rechargeChannelsSchema>[number];
export const RECHARGE_CHANNELS_KEY = "store.recharge_channels";

export async function readRechargeChannels(db: D1DatabaseLike, shopId: string) {
  const row = await db.prepare("SELECT value_json FROM app_settings WHERE shop_id=? AND key=?")
    .bind(shopId, RECHARGE_CHANNELS_KEY).first<{ value_json: string }>();
  try {
    const parsed = rechargeChannelsSchema.safeParse(JSON.parse(row?.value_json ?? "[]"));
    return parsed.success ? parsed.data : [];
  } catch { return []; }
}
