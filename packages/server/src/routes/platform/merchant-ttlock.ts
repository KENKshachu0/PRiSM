import { createD1Repositories } from "@prism/adapter-d1";
import { withOperationLease } from "@prism/application";
import { ttlockManagementOperations, ttlockManagementOperation, executeTTLockManagement, validateTTLockManagementInput, presentTTLockManagementResult } from "../../hardware/ttlock-management.js";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { normalizeTTLockConnectionConfig } from "@prism/application";
import type { AppBindings } from "../../bindings.js";
import { sha256Hex } from "../../crypto.js";
import { jsonError } from "../../http.js";
import { logger } from "../../log.js";
import { requireUser } from "../../middleware/auth.js";
import {
  TTLockApiError,
  sanitizeTTLockRecord,
  type TTLockClient,
  type TTLockGateway,
  type TTLockPassageModeConfig,
  type TTLockRecord,
} from "../../hardware/ttlock.js";
import { createRuntimeBus } from "../../resources/capabilities/runtime.js";
import {
  DOOR_LIVE_BATTERY_COOLDOWN_MS,
  DOOR_OPEN_STATE_COOLDOWN_MS,
  createShopTTLockClient,
  emptyDoorSummary,
  hasTTLockCredentials,
  isSummaryStale,
  mergeDoorSummary,
  presentDoorSummary,
  readDoorSummary,
  readShopTTLockConnection,
  type DoorSummaryState,
} from "../../resources/capabilities/ttlock-service.js";
import { doorConfigOf, listResources, loadResource } from "../../resources/resource.js";
import { assertResourceShop, canConfigureResource } from "./merchant-resources.js";

const log = logger("ttlock");

export const merchantTtlockRouter = new Hono<AppBindings>();
export const ttlockWebhookRouter = new Hono<AppBindings>();

type C = Context<AppBindings>;

async function setShopResponseTimeZone(c: C, shopId: string) {
  const row = await c.env.DB.prepare(
    "SELECT COALESCE((SELECT json_extract(value_json, '$.timeZone') FROM app_settings WHERE shop_id = ? AND key = 'store.profile'), 'Asia/Shanghai') AS time_zone",
  )
    .bind(shopId)
    .first<{ time_zone: string }>();
  if (row?.time_zone) c.set("responseTimeZone", row.time_zone);
}

async function requireDoorResource(c: C, write = false) {
  const user = requireUser(c);
  const id = c.req.param("id");
  if (!id) jsonError(400, "缺少资源编号", "INVALID_REQUEST");
  const machine = await c.env.DB.prepare("SELECT shop_id, enabled FROM machines WHERE id=?")
    .bind(id)
    .first<{ shop_id: string; enabled: number }>();
  if (!machine) jsonError(404, "没有找到这个资源", "DEVICE_NOT_FOUND");
  await assertResourceShop(c, user, machine.shop_id);
  if (write) {
    if (user.role !== "admin") {
      const role = await c.env.DB.prepare(
        `SELECT s.role FROM shop_staff_accounts a JOIN staff_users s
         ON s.shop_id=a.shop_id AND s.id=a.staff_id
         WHERE a.shop_id=? AND a.user_id=? AND s.status='active'`,
      )
        .bind(machine.shop_id, user.id)
        .first<{ role: string }>();
      if (role?.role === "viewer") jsonError(403, "只读账号不能操作设备", "FORBIDDEN");
    }
    if (!machine.enabled) jsonError(409, "这个资源已停用", "DEVICE_DISABLED");
  }
  const device = await loadResource(c.env.DB, machine.shop_id, id);
  const door = device ? doorConfigOf(device) : null;
  if (!device || !door) jsonError(409, "这里不支持此操作", "DEVICE_ACTION_UNSUPPORTED");
  await setShopResponseTimeZone(c, machine.shop_id);
  return { shopId: machine.shop_id, device, lockId: door.lockId };
}

type LoadedDoorDevice = NonNullable<Awaited<ReturnType<typeof loadResource>>>;

async function emitLowBatterySignal(input: {
  c: C;
  shopId: string;
  device: LoadedDoorDevice;
  electricQuantity: number;
  now: Date;
  via: "merchant" | "api";
}) {
  await createRuntimeBus({
    db: input.c.env.DB,
    env: input.c.env,
    shopId: input.shopId,
    now: () => input.now,
    via: { channel: input.via, resourceId: null },
  }).signal({
    device: input.device,
    capability: "door",
    name: "door.battery.low",
    payload: { electricQuantity: input.electricQuantity },
  });
}

async function syncDoorCloud(input: {
  c: C;
  shopId: string;
  device: LoadedDoorDevice;
  lockId: number;
  client: TTLockClient;
  existing: DoorSummaryState | null;
  now: Date;
}): Promise<{ summary: DoorSummaryState; gateways: TTLockGateway[]; cloudError: string | null }> {
  const { c, shopId, device, lockId, client, existing, now } = input;
  const nowIso = now.toISOString();
  const [detailRes, gatewaysRes, passageRes] = await Promise.allSettled([
    client.getLockDetail(lockId),
    client.listGatewaysByLock(lockId),
    client.getPassageMode(lockId),
  ]);

  const gateways = gatewaysRes.status === "fulfilled" ? gatewaysRes.value : [];
  const detail = detailRes.status === "fulfilled" ? detailRes.value : null;
  const passageMode: TTLockPassageModeConfig | undefined =
    passageRes.status === "fulfilled" ? passageRes.value : undefined;

  let cloudError: string | null = null;
  if (detailRes.status === "rejected") {
    cloudError =
      detailRes.reason instanceof Error ? detailRes.reason.message : "无法读取 TTLock 云端门锁详情";
  } else if (gatewaysRes.status === "rejected" && !detail) {
    cloudError =
      gatewaysRes.reason instanceof Error ? gatewaysRes.reason.message : "无法读取 TTLock 网关状态";
  }

  const base = existing && existing.lockId === lockId ? existing : emptyDoorSummary(lockId);
  if (!detail && gatewaysRes.status !== "fulfilled" && passageMode === undefined) {
    return { summary: base, gateways, cloudError };
  }

  const hasGateway =
    gatewaysRes.status === "fulfilled"
      ? gateways.length > 0 || (detail?.hasGateway ?? false)
      : detail
        ? detail.hasGateway
        : base.hasGateway;

  const updated = await mergeDoorSummary(
    { db: c.env.DB, env: c.env, shopId, now: () => now },
    device.id,
    lockId,
    {
      ...(detail
        ? {
            lockAlias: detail.lockAlias,
            lockMac: detail.lockMac,
            featureValue: detail.featureValue,
            modelNum: detail.modelNum,
            firmwareRevision: detail.firmwareRevision,
            ...(detail.electricQuantity !== null
              ? { electricQuantity: detail.electricQuantity, electricUpdatedAt: nowIso }
              : {}),
            syncedAt: nowIso,
          }
        : {}),
      ...(hasGateway !== null ? { hasGateway } : {}),
      ...(passageMode !== undefined ? { passageMode } : {}),
    },
    {
      onLowBattery: (electricQuantity) =>
        emitLowBatterySignal({ c, shopId, device, electricQuantity, now, via: "merchant" }),
    },
  );
  return { summary: updated, gateways, cloudError };
}

merchantTtlockRouter.get("/ttlock/locks", async (c) => {
  const user = requireUser(c);
  const shopId = c.req.query("shopId");
  if (!shopId) jsonError(400, "请选择店铺", "SHOP_REQUIRED");
  await assertResourceShop(c, user, shopId);
  if (!(await canConfigureResource(c, user, shopId))) {
    jsonError(403, "只读账号不能配置资源", "FORBIDDEN");
  }
  const { client, connection } = await createShopTTLockClient({
    db: c.env.DB,
    shopId,
  });
  if (!hasTTLockCredentials(connection)) {
    jsonError(409, "请先在「设置 → 设备与连接」配置 TTLock 账号", "TTLOCK_NOT_CONFIGURED");
  }
  let locksResult: Awaited<ReturnType<TTLockClient["listLocks"]>>;
  try {
    locksResult = await client.listLocks({ pageNo: 1, pageSize: 100 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "TTLock 门锁列表获取失败";
    if (!(error instanceof TTLockApiError)) {
      log.error("failed to list TTLock locks", { event: "ttlock_list_locks_error", shopId, error });
    }
    jsonError(502, message, "TTLOCK_UNAVAILABLE");
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const byLockId = new Map(locksResult.list.map((lock) => [lock.lockId, lock]));
  const resources = await listResources(c.env.DB, shopId).catch(() => []);
  await Promise.all(
    resources.flatMap((device) => {
      const door = doorConfigOf(device);
      const lock = door ? byLockId.get(door.lockId) : undefined;
      if (!door || !lock) return [];
      return [
        mergeDoorSummary(
          { db: c.env.DB, env: c.env, shopId, now: () => now },
          device.id,
          lock.lockId,
          {
            lockAlias: lock.lockAlias,
            lockMac: lock.lockMac,
            hasGateway: lock.hasGateway,
            ...(lock.featureValue ? { featureValue: lock.featureValue } : {}),
            ...(lock.electricQuantity !== null
              ? { electricQuantity: lock.electricQuantity, electricUpdatedAt: nowIso }
              : {}),
            syncedAt: nowIso,
          },
          {
            onLowBattery: (electricQuantity) =>
              emitLowBatterySignal({ c, shopId, device, electricQuantity, now, via: "merchant" }),
          },
        ).catch(() => undefined),
      ];
    }),
  );

  return c.json({ locks: locksResult.list });
});

const testConnectionSchema = z
  .object({
    baseUrl: z.string().trim().optional(),
    clientId: z.string().trim().optional(),
    clientSecret: z.string().trim().optional(),
    appAccount: z.string().trim().optional(),
    appPwd: z.string().trim().optional(),
    accessToken: z.string().trim().optional(),
    refreshToken: z.string().trim().optional(),
  })
  .optional();

merchantTtlockRouter.post("/ttlock/test", async (c) => {
  const user = requireUser(c);
  const shopId = c.req.query("shopId");
  if (!shopId) jsonError(400, "请选择店铺", "SHOP_REQUIRED");
  await assertResourceShop(c, user, shopId);
  if (!(await canConfigureResource(c, user, shopId))) {
    jsonError(403, "只读账号不能配置资源", "FORBIDDEN");
  }
  const rawBody = await c.req.json().catch(() => ({}));
  const body = testConnectionSchema.parse(rawBody) ?? {};
  const saved = await readShopTTLockConnection(c.env.DB, shopId);
  const hasTokenOverride =
    typeof body.accessToken === "string" && body.accessToken !== saved.accessToken;
  const connection = normalizeTTLockConnectionConfig({
    baseUrl: body.baseUrl && body.baseUrl.length > 0 ? body.baseUrl : saved.baseUrl,
    clientId: body.clientId !== undefined ? body.clientId : saved.clientId,
    clientSecret: body.clientSecret !== undefined ? body.clientSecret : saved.clientSecret,
    appAccount: body.appAccount !== undefined ? body.appAccount : saved.appAccount,
    appPwd: body.appPwd !== undefined ? body.appPwd : saved.appPwd,
    accessToken: body.accessToken !== undefined ? body.accessToken : saved.accessToken,
    refreshToken: body.refreshToken !== undefined ? body.refreshToken : saved.refreshToken,
    accessTokenExpiresAt: hasTokenOverride ? null : saved.accessTokenExpiresAt ?? null,
    callbackSecret: saved.callbackSecret ?? "",
  });

  if (!hasTTLockCredentials(connection)) {
    jsonError(400, "请先填写完整的 TTLock 账号凭据", "TTLOCK_NOT_CONFIGURED");
  }

  const { client } = await createShopTTLockClient({
    db: c.env.DB,
    shopId,
    connectionOverride: connection,
  });

  try {
    const result = await client.listLocks({ pageNo: 1, pageSize: 100 });
    return c.json({ ok: true, lockCount: result.list.length, locks: result.list });
  } catch (error) {
    const message = error instanceof Error ? error.message : "TTLock 连接测试失败";
    if (!(error instanceof TTLockApiError)) {
      log.error("TTLock connection test failed", { event: "ttlock_test_error", shopId, error });
    }
    jsonError(502, message, "TTLOCK_UNAVAILABLE");
  }
});

merchantTtlockRouter.get("/machines/:id/door", async (c) => {
  const { shopId, device, lockId } = await requireDoorResource(c, false);
  const cached = await readDoorSummary(c.env.DB, shopId, device.id);
  const matchedCache = cached && cached.lockId === lockId ? cached : null;
  const connection = await readShopTTLockConnection(c.env.DB, shopId);
  const configured = hasTTLockCredentials(connection);

  let summary = matchedCache ?? emptyDoorSummary(lockId);
  let gateways: TTLockGateway[] = [];
  let cloudError: string | null = null;

  const now = new Date();
  const shouldSync =
    c.req.query("sync") === "cloud" &&
    configured &&
    (c.req.query("force") === "1" || isSummaryStale(matchedCache, now.getTime()));

  if (shouldSync) {
    const { client } = await createShopTTLockClient({ db: c.env.DB, shopId, now: () => now });
    const synced = await syncDoorCloud({
      c,
      shopId,
      device,
      lockId,
      client,
      existing: matchedCache,
      now,
    });
    summary = synced.summary;
    gateways = synced.gateways;
    cloudError = synced.cloudError;
  }

  return c.json({
    lockId,
    configured,
    summary: presentDoorSummary(summary),
    gateways,
    cloudError,
  });
});

const refreshSchema = z.object({
  mode: z.enum(["cloud", "battery", "open_state"]),
});

merchantTtlockRouter.post("/machines/:id/door/refresh", async (c) => {
  const { shopId, device, lockId } = await requireDoorResource(c, true);
  const body = refreshSchema.parse(await c.req.json().catch(() => null));
  const now = new Date();
  const nowIso = now.toISOString();
  const { client, connection } = await createShopTTLockClient({
    db: c.env.DB,
    shopId,
    now: () => now,
  });
  if (!hasTTLockCredentials(connection)) {
    jsonError(409, "请先在「设置 → 设备与连接」配置 TTLock 账号", "TTLOCK_NOT_CONFIGURED");
  }
  const cached = await readDoorSummary(c.env.DB, shopId, device.id);
  const matchedCache = cached && cached.lockId === lockId ? cached : null;

  if (body.mode === "cloud") {
    const synced = await syncDoorCloud({
      c,
      shopId,
      device,
      lockId,
      client,
      existing: matchedCache,
      now,
    });
    if (synced.cloudError && !synced.summary.syncedAt) {
      jsonError(502, synced.cloudError, "TTLOCK_UNAVAILABLE");
    }
    return c.json({
      lockId,
      summary: presentDoorSummary(synced.summary),
      gateways: synced.gateways,
      ...(synced.cloudError ? { cloudError: synced.cloudError } : {}),
    });
  }

  if (body.mode === "battery") {
    if (matchedCache?.liveBatteryQueriedAt) {
      const elapsed = now.getTime() - Date.parse(matchedCache.liveBatteryQueriedAt);
      if (Number.isFinite(elapsed) && elapsed < DOOR_LIVE_BATTERY_COOLDOWN_MS) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((DOOR_LIVE_BATTERY_COOLDOWN_MS - elapsed) / 1000),
        );
        return c.json(
          {
            error: {
              code: "TTLOCK_BATTERY_COOLDOWN",
              message: `为节省门锁电池电量，请 ${retryAfterSeconds} 秒后再实时读取`,
              details: { retryAfterSeconds },
            },
          },
          429,
        );
      }
    }
    try {
      const { electricQuantity } = await client.queryElectricQuantity(lockId);
      const updated = await mergeDoorSummary(
        { db: c.env.DB, env: c.env, shopId, now: () => now },
        device.id,
        lockId,
        {
          electricQuantity,
          electricUpdatedAt: nowIso,
          liveBatteryQueriedAt: nowIso,
        },
        {
          onLowBattery: (pct) =>
            emitLowBatterySignal({ c, shopId, device, electricQuantity: pct, now, via: "merchant" }),
        },
      );
      return c.json({ lockId, summary: presentDoorSummary(updated) });
    } catch (error) {
      const message = error instanceof Error ? error.message : "实时读取门锁电量失败";
      if (!(error instanceof TTLockApiError)) {
        log.error("failed to query TTLock battery", { event: "ttlock_battery_error", shopId, lockId, error });
      }
      jsonError(502, message, "TTLOCK_UNAVAILABLE");
    }
  }

  if (matchedCache?.openStateUpdatedAt) {
    const elapsed = now.getTime() - Date.parse(matchedCache.openStateUpdatedAt);
    if (Number.isFinite(elapsed) && elapsed < DOOR_OPEN_STATE_COOLDOWN_MS) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((DOOR_OPEN_STATE_COOLDOWN_MS - elapsed) / 1000),
      );
      return c.json(
        {
          error: {
            code: "TTLOCK_OPEN_STATE_COOLDOWN",
            message: `请 ${retryAfterSeconds} 秒后再查询锁舌状态`,
            details: { retryAfterSeconds },
          },
        },
        429,
      );
    }
  }
  try {
    const openState = await client.queryOpenState(lockId);
    const updated = await mergeDoorSummary(
      { db: c.env.DB, env: c.env, shopId, now: () => now },
      device.id,
      lockId,
      {
        openState: openState.status,
        openStateUpdatedAt: nowIso,
      },
    );
    return c.json({ lockId, summary: presentDoorSummary(updated) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "查询锁舌状态失败";
    if (!(error instanceof TTLockApiError)) {
      log.error("failed to query TTLock open state", { event: "ttlock_open_state_error", shopId, lockId, error });
    }
    jsonError(502, message, "TTLOCK_UNAVAILABLE");
  }
});

merchantTtlockRouter.get("/machines/:id/door/management", async (c) => {
  c.header("Cache-Control", "no-store");
  const { shopId } = await requireDoorResource(c, true);
  if (!await canConfigureResource(c, requireUser(c), shopId)) jsonError(403, "只有店主和管理员可以管理开门凭据", "FORBIDDEN");
  return c.json({ operations: ttlockManagementOperations });
});

merchantTtlockRouter.post("/machines/:id/door/management", async (c) => {
  c.header("Cache-Control", "no-store");
  const { shopId, device, lockId } = await requireDoorResource(c, true);
  if (!await canConfigureResource(c, requireUser(c), shopId)) jsonError(403, "只有店主和管理员可以管理开门凭据", "FORBIDDEN");
  const body = z.object({
    operationId: z.string().uuid(),
    command: z.string().refine((id) => !!ttlockManagementOperation(id), "不支持这个门锁操作"),
    parameters: z.record(z.string(), z.unknown()),
    confirmed: z.boolean().optional(),
  }).strict().parse(await c.req.json());
  const spec = ttlockManagementOperation(body.command)!;
  if (spec.destructive && (!spec.confirmWhen || body.parameters[spec.confirmWhen.field] === spec.confirmWhen.value) && !body.confirmed) jsonError(422, "请确认此操作", "CONFIRMATION_REQUIRED");
  const parameters = validateTTLockManagementInput(body.command, body.parameters);
  const user = requireUser(c);
  if (spec.readOnly) {
    const { client, connection } = await createShopTTLockClient({ db: c.env.DB, shopId });
    if (!hasTTLockCredentials(connection)) jsonError(409, "请先配置 TTLock 账号", "TTLOCK_NOT_CONFIGURED");
    try {
      return c.json({ completed: true, replayed: false, result: presentTTLockManagementResult(await executeTTLockManagement(client, lockId, body.command, parameters)) });
    } catch (error) {
      if (error instanceof TTLockApiError) jsonError(502, `TTLock 查询失败（${error.errcode ?? "未确认"}）`, "TTLOCK_UNAVAILABLE");
      throw error;
    }
  }
  const hashSecret = c.env.SESSION_SECRET || c.env.URL_ENCRYPTION_KEY;
  if (!hashSecret) jsonError(503, "门锁管理尚未配置会话密钥", "TTLOCK_NOT_CONFIGURED");
  const hashKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(hashSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const hashInput = JSON.stringify({ lockId, command: body.command, parameters: Object.fromEntries(Object.entries(parameters).sort(([a], [b]) => a.localeCompare(b))) });
  const requestHash = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", hashKey, new TextEncoder().encode(hashInput))), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const repositories = createD1Repositories({ db: c.env.DB, shopId, id: () => crypto.randomUUID(), now: () => new Date() });
  return withOperationLease({ repository: repositories.operationLocks, scope: "ttlock.management", resourceId: body.operationId, now: () => new Date() }, async () => {
    const previous = await c.env.DB.prepare("SELECT device_id, action, status, payload_json FROM device_operations WHERE shop_id=? AND id=?")
      .bind(shopId, body.operationId).first<{ device_id: string; action: string; status: string; payload_json: string }>();
    if (previous) {
      const payload = JSON.parse(previous.payload_json) as { requestHash?: string };
      if (previous.device_id !== device.id || previous.action !== "door.manage" || payload.requestHash !== requestHash) jsonError(409, "请求编号已用于其他操作", "OPERATION_CONFLICT");
      if (previous.status !== "succeeded") jsonError(409, "此操作尚未确认完成，请先查询门锁后再决定是否重试", "TTLOCK_OPERATION_UNCONFIRMED");
      return c.json({ completed: true, replayed: true, result: null });
    }
    const bus = createRuntimeBus({ db: c.env.DB, env: c.env, shopId, via: { channel: "merchant", resourceId: null } });
    const outcome = await bus.perform({
      device, action: "door.manage", operationId: body.operationId,
      actor: { type: "staff", staffId: user.id },
      payload: { command: body.command, label: spec.label, requestHash },
      transient: { parameters },
    });
    if (outcome.operation.status !== "succeeded") jsonError(502, outcome.operation.failure ?? "门锁没有确认操作结果", "TTLOCK_UNAVAILABLE");
    // The advanced passage editor may change several time slots; do not display the old single-slot cache as current.
    if (body.command.startsWith("lock.") || body.command.startsWith("setting.") || body.command === "passage.set") {
      await mergeDoorSummary({ db: c.env.DB, env: c.env, shopId }, device.id, lockId, { syncedAt: null, ...(body.command === "passage.set" ? { passageMode: null } : {}) });
    }
    return c.json({ completed: true, replayed: false, result: presentTTLockManagementResult(outcome.result) });
  });
});

merchantTtlockRouter.get("/machines/:id/door/records", async (c) => {
  const { shopId, device, lockId } = await requireDoorResource(c, false);
  const pageNo = clampInt(c.req.query("pageNo"), 1, 1, 1000);
  const pageSize = clampInt(c.req.query("pageSize"), 20, 1, 50);
  const days = clampInt(c.req.query("days"), 7, 1, 90);
  const now = new Date();
  const { client, connection } = await createShopTTLockClient({
    db: c.env.DB,
    shopId,
    now: () => now,
  });
  if (!hasTTLockCredentials(connection)) {
    jsonError(409, "请先在「设置 → 设备与连接」配置 TTLock 账号", "TTLOCK_NOT_CONFIGURED");
  }
  let page: Awaited<ReturnType<TTLockClient["listLockRecords"]>>;
  try {
    page = await client.listLockRecords(lockId, {
      startDate: now.getTime() - days * 86_400_000,
      endDate: now.getTime(),
      pageNo,
      pageSize,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "读取门锁开锁记录失败";
    if (!(error instanceof TTLockApiError)) {
      log.error("failed to list TTLock records", { event: "ttlock_records_error", shopId, lockId, error });
    }
    jsonError(502, message, "TTLOCK_UNAVAILABLE");
  }

  if (pageNo === 1) {
    const newestBattery = newestRecordBattery(page.list);
    if (newestBattery) {
      const cached = await readDoorSummary(c.env.DB, shopId, device.id);
      const cachedBatteryMs = cached?.electricUpdatedAt ? Date.parse(cached.electricUpdatedAt) : 0;
      if (!cached || cached.lockId !== lockId || !Number.isFinite(cachedBatteryMs) || newestBattery.lockDate > cachedBatteryMs) {
        await mergeDoorSummary(
          { db: c.env.DB, env: c.env, shopId, now: () => now },
          device.id,
          lockId,
          {
            electricQuantity: newestBattery.electricQuantity,
            electricUpdatedAt: new Date(newestBattery.lockDate).toISOString(),
          },
          {
            onLowBattery: (pct) =>
              emitLowBatterySignal({ c, shopId, device, electricQuantity: pct, now, via: "merchant" }),
          },
        ).catch(() => undefined);
      }
    }
  }

  return c.json({
    records: page.list.map((record) => ({
      ...record,
      lockAt: new Date(record.lockDate).toISOString(),
      serverAt: record.serverDate ? new Date(record.serverDate).toISOString() : null,
    })),
    pageNo: page.pageNo,
    pageSize: page.pageSize,
    pages: page.pages,
    total: page.total,
  });
});

ttlockWebhookRouter.post("/callback/:shopPublicId", async (c) => {
  const shopPublicId = c.req.param("shopPublicId")?.trim();
  if (!shopPublicId) jsonError(400, "缺少店铺标识", "INVALID_REQUEST");
  const shop = await c.env.DB.prepare("SELECT id FROM shops WHERE public_id=?")
    .bind(shopPublicId)
    .first<{ id: string }>();
  if (!shop) jsonError(404, "店铺不存在", "SHOP_NOT_FOUND");

  const connection = await readShopTTLockConnection(c.env.DB, shop.id);
  const expectedSecret = connection.callbackSecret?.trim() || "";
  const providedSecret =
    c.req.query("secret")?.trim() || c.req.header("x-ttlock-secret")?.trim() || "";
  if (!expectedSecret || !constantTimeEqual(providedSecret, expectedSecret)) {
    jsonError(403, "回调密钥无效", "FORBIDDEN");
  }

  const body = await parseWebhookBody(c);
  const notifyType = stringOrNumberText(body.notifyType);
  const topLockId = Number(body.lockId);
  const fallbackLockId = Number.isInteger(topLockId) && topLockId > 0 ? topLockId : null;
  const lockMac = typeof body.lockMac === "string" && body.lockMac.trim() ? body.lockMac.trim() : null;
  if (notifyType !== "1") {
    return c.text("success", 200);
  }

  let rawRecords: unknown[] = [];
  if (typeof body.records === "string" && body.records.trim()) {
    try {
      const parsed: unknown = JSON.parse(body.records);
      if (Array.isArray(parsed)) rawRecords = parsed;
    } catch {
      rawRecords = [];
    }
  } else if (Array.isArray(body.records)) {
    rawRecords = body.records;
  }

  const sanitized = rawRecords.flatMap((entry) => {
    const record = sanitizeTTLockRecord(entry);
    return record ? [record] : [];
  });
  if (!sanitized.length) {
    return c.text("success", 200);
  }

  // Group records by lockId (using per-record lockId first and falling back to top-level lockId)
  // so callbacks that omit top-level lockId still route cleanly.
  const recordsByLock = new Map<number, TTLockRecord[]>();
  for (const record of sanitized) {
    const targetLockId = record.lockId ?? fallbackLockId;
    if (!targetLockId) continue;
    const list = recordsByLock.get(targetLockId);
    if (list) list.push(record);
    else recordsByLock.set(targetLockId, [record]);
  }
  if (!recordsByLock.size) {
    return c.text("success", 200);
  }

  const allResources = await listResources(c.env.DB, shop.id);
  for (const [lockId, lockRecords] of recordsByLock) {
    const resources = allResources.filter(
      (device) => device.enabled && doorConfigOf(device)?.lockId === lockId,
    );
    if (!resources.length) continue;

    const newestBattery = newestRecordBattery(lockRecords);

    for (const device of resources) {
      const candidates = await Promise.all(
        lockRecords.map(async (record) => {
          const digest = await sha256Hex(
            `${device.id}:${record.lockDate}:${record.recordType}:${record.success ? 1 : 0}`,
          );
          return {
            id: `ttlock_${digest.slice(0, 28)}`,
            record,
          };
        }),
      );

      const unique = new Map<string, TTLockRecord>();
      for (const candidate of candidates) {
        if (!unique.has(candidate.id)) unique.set(candidate.id, candidate.record);
      }

      const existingIds = new Set(
        (
          await c.env.DB.prepare(
            "SELECT id FROM device_events WHERE shop_id = ? AND id IN (SELECT value FROM json_each(?))",
          )
            .bind(shop.id, JSON.stringify([...unique.keys()]))
            .all<{ id: string }>()
        ).results.map((row) => row.id),
      );

      for (const [eventId, record] of unique) {
        if (existingIds.has(eventId)) continue;
        await createRuntimeBus({
          db: c.env.DB,
          env: c.env,
          shopId: shop.id,
          id: () => eventId,
          now: () => new Date(record.lockDate),
          via: { channel: "api", resourceId: null },
        }).signal({
          device,
          capability: "door",
          name: "door.record",
          payload: {
            recordType: record.recordType,
            recordTypeLabel: record.recordTypeLabel,
            success: record.success,
            ...(record.username ? { username: record.username } : {}),
            ...(record.electricQuantity !== null
              ? { electricQuantity: record.electricQuantity }
              : {}),
            lockDate: record.lockDate,
          },
        });
      }

      if (newestBattery || lockMac) {
        const now = new Date();
        await mergeDoorSummary(
          { db: c.env.DB, env: c.env, shopId: shop.id, now: () => now },
          device.id,
          lockId,
          {
            ...(lockMac ? { lockMac } : {}),
            ...(newestBattery
              ? {
                  electricQuantity: newestBattery.electricQuantity,
                  electricUpdatedAt: new Date(newestBattery.lockDate).toISOString(),
                }
              : {}),
          },
          {
            onLowBattery: (pct) =>
              emitLowBatterySignal({ c, shopId: shop.id, device, electricQuantity: pct, now, via: "api" }),
          },
        );
      }
    }
  }

  return c.text("success", 200);
});

async function parseWebhookBody(c: C): Promise<Record<string, unknown>> {
  const contentType = c.req.header("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json")) {
    const parsed = await c.req.json().catch(() => null);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  }
  const text = await c.req.text();
  if (!text) return {};
  return Object.fromEntries(new URLSearchParams(text).entries());
}

function newestRecordBattery(
  records: readonly TTLockRecord[],
): { electricQuantity: number; lockDate: number } | null {
  let latest: { electricQuantity: number; lockDate: number } | null = null;
  for (const record of records) {
    if (record.electricQuantity === null) continue;
    if (!latest || record.lockDate >= latest.lockDate) {
      latest = { electricQuantity: record.electricQuantity, lockDate: record.lockDate };
    }
  }
  return latest;
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function stringOrNumberText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length === 0) return false;
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}
