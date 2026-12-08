import { Hono, type Context } from "hono";
import { z } from "zod";
import { normalizePricingConfigDraft, simulateBilling } from "@prism/application";
import type { PricingConfig } from "@prism/core";
import type { AppBindings } from "../../bindings.js";
import { jsonError } from "../../http.js";
import { requireShopAnyPermission, requireShopPermission } from "../../middleware/auth.js";
import { getShop, getShopDeps } from "../../middleware/tenant.js";
import { toPricingConfigManagementView, toStaffPricingExtensionView } from "./views.js";
import { applyDuePricingChanges, ensurePricingBaseline, pricingActor, readCurrentSnapshot, recordPricingChange, syncDirectEdit } from "../../pricing-changes.js";

/**
 * Runs a direct edit of the price list and records it: the change goes into
 * the history, and into every scheduled change that had left it alone. The
 * response says which scheduled changes will override it instead.
 */
async function directEdit<T>(c: Context<AppBindings>, staffId: string, edit: () => Promise<T>) {
  const shop = getShop(c);
  const pricing = { db: c.env.DB, env: c.env, shopId: shop.id };
  await applyDuePricingChanges(pricing);
  await ensurePricingBaseline(c.env.DB, shop.id);
  const before = await readCurrentSnapshot(c.env.DB, shop.id);
  const result = await edit();
  const pendingConflicts = await syncDirectEdit(pricing, before, { staffId });
  await recordPricingChange(c.env.DB, shop.id, {
    source: "edit",
    actor: await pricingActor(c.env.DB, shop.id, { userId: c.get("user")?.id ?? null, staffId }),
  });
  return { result, pendingConflicts };
}

export const pricingRouter = new Hono<AppBindings>();

const relationsInput = z.object({
  requires: z.array(z.string().min(1)).max(50),
  conflicts: z.array(z.string().min(1)).max(50),
}).strict();

// List Pricing Configs
pricingRouter.get("/", async (c) => {
  const shop = getShop(c);
  await requireShopAnyPermission(c, shop, ["pricing.read", "sessions.read", "resources.read"]);
  await applyDuePricingChanges({ db: c.env.DB, env: c.env, shopId: shop.id });
  const deps = getShopDeps(c);
  const configs = await deps.staffPricingCommands.listPricingConfigs();
  return c.json({ pricingConfigs: configs.map(toPricingConfigManagementView) });
});

// Read-only quote of arbitrary overlapping sessions, using either the shop's
// current plans or a provided schedule snapshot (future, historical, or draft).
pricingRouter.post("/simulate/preview", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "pricing.read", "没有查看计费方案的权限");
  const body = z.object({
    sessions: z.array(z.object({
      startedAt: z.string(),
      endedAt: z.string(),
      pricingConfigId: z.string().min(1),
      pricingTierId: z.string().min(1).max(64).nullable().optional(),
    })).min(1).max(30),
    pricingConfigs: z.array(z.object({
      id: z.string().min(1),
      kind: z.enum(["time.priority", "time.cap", "charge.fixed"]),
      name: z.string().trim().min(1).max(80),
      enabled: z.boolean(),
      status: z.enum(["active", "archived"]).optional(),
      provider: z.record(z.string(), z.unknown()),
      relations: z.object({
        requires: z.array(z.string().min(1)).max(50),
        conflicts: z.array(z.string().min(1)).max(50),
      }).optional(),
    })).max(200).optional(),
  }).parse(await c.req.json());
  let configs: PricingConfig[];
  if (body.pricingConfigs) {
    configs = [];
    for (const plan of body.pricingConfigs) {
      configs.push(await normalizePricingConfigDraft(
        { ...plan, provider: plan.provider as PricingConfig["provider"] },
        { now: () => new Date(), allowLegacyDateTimeRange: true },
      ));
    }
  } else {
    configs = await getShopDeps(c).staffPricingCommands.listPricingConfigs();
  }
  return c.json(await simulateBilling({
    sessions: body.sessions,
    pricingConfigs: configs,
    timeZone: shop.time_zone || "UTC",
  }));
});

// Create Pricing Config
pricingRouter.post("/", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopPermission(c, shop, "pricing.manage", "没有管理计费方案的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<any>();
  const { result: config, pendingConflicts } = await directEdit(c, principal.staffId, () => deps.staffPricingCommands.createPricingConfig({
    kind: body.kind,
    name: body.name,
    enabled: body.enabled ?? true,
    provider: body.provider,
    relations: relationsInput.optional().parse(body.relations),
    staffId: principal.staffId,
  }));
  return c.json({ pricingConfig: toPricingConfigManagementView(config), pendingConflicts }, 201);
});

// Pricing Extensions
pricingRouter.get("/extensions", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "pricing.read", "没有查看计费方案的权限");
  const deps = getShopDeps(c);
  const commandsWithExtensions = deps.staffPricingCommands as {
    listPricingExtensions?: () => Promise<any[]>;
  };
  const extensions = commandsWithExtensions.listPricingExtensions
    ? await commandsWithExtensions.listPricingExtensions()
    : [];
  return c.json({ pricingExtensions: extensions.map(toStaffPricingExtensionView) });
});

// Single Pricing Config
pricingRouter.get("/:pricingConfigId", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "pricing.read", "没有查看计费方案的权限");
  const deps = getShopDeps(c);
  const config = await deps.repositories.pricingConfigs.findById(c.req.param("pricingConfigId"));
  if (!config) {
    jsonError(404, "Pricing config not found.", "PRICING_CONFIG_NOT_FOUND");
  }
  return c.json({ pricingConfig: toPricingConfigManagementView(config) });
});

// Update Pricing Config
pricingRouter.patch("/:pricingConfigId", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopPermission(c, shop, "pricing.manage", "没有管理计费方案的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<any>();
  const { result: config, pendingConflicts } = await directEdit(c, principal.staffId, () => deps.staffPricingCommands.updatePricingConfig({
    pricingConfigId: c.req.param("pricingConfigId"),
    name: body.name,
    enabled: body.enabled,
    provider: body.provider,
    relations: relationsInput.optional().parse(body.relations),
    staffId: principal.staffId,
  }));
  return c.json({ pricingConfig: toPricingConfigManagementView(config), pendingConflicts });
});

// Archive Pricing Config
pricingRouter.post("/:pricingConfigId/archive", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopPermission(c, shop, "pricing.manage", "没有管理计费方案的权限");
  const deps = getShopDeps(c);
  const { result: config, pendingConflicts } = await directEdit(c, principal.staffId, () => deps.staffPricingCommands.archivePricingConfig({
    pricingConfigId: c.req.param("pricingConfigId"),
    staffId: principal.staffId,
  }));
  return c.json({ pricingConfig: toPricingConfigManagementView(config), pendingConflicts });
});

// Restore Pricing Config
pricingRouter.post("/:pricingConfigId/restore", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopPermission(c, shop, "pricing.manage", "没有管理计费方案的权限");
  const deps = getShopDeps(c);
  const { result: config, pendingConflicts } = await directEdit(c, principal.staffId, () => deps.staffPricingCommands.restorePricingConfig({
    pricingConfigId: c.req.param("pricingConfigId"),
    staffId: principal.staffId,
  }));
  return c.json({ pricingConfig: toPricingConfigManagementView(config), pendingConflicts });
});

// Pricing Timeline
pricingRouter.get("/:pricingConfigId/timeline", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "pricing.read", "没有查看计费方案的权限");
  const deps = getShopDeps(c);
  const localDate = c.req.query("date") ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) {
    jsonError(400, "Pricing timeline date must use YYYY-MM-DD.", "INVALID_TIMELINE_DATE");
  }
  const timeline = await deps.staffPricingCommands.getPricingTimeline({
    pricingConfigId: c.req.param("pricingConfigId"),
    localDate,
  });
  return c.json({ timeline });
});

// Preview Pricing Timeline
pricingRouter.post("/timeline/preview", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "pricing.read", "没有查看计费方案的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<any>();
  const localDate = body.localDate ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) {
    jsonError(400, "Pricing timeline date must use YYYY-MM-DD.", "INVALID_TIMELINE_DATE");
  }
  const timeline = await deps.staffPricingCommands.previewPricingTimeline({
    localDate,
    displayTimeZone: body.displayTimeZone ?? shop.time_zone,
    provider: body.provider,
  });
  return c.json({ timeline });
});
