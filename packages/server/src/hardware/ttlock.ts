import type { TTLockConnectionConfig } from "@prism/application";

export type TTLockFetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

export const TTLOCK_LOW_BATTERY_THRESHOLD = 20;

export type TTLockOpenState = {
  state: number;
  status: "locked" | "unlocked" | "unknown";
};

export type TTLockFeatures = {
  passcode: boolean;
  icCard: boolean;
  fingerprint: boolean;
  remoteUnlock: boolean;
  doorSensor: boolean;
  passageMode: boolean;
};

export type TTLockLockSummary = {
  lockId: number;
  lockName: string;
  lockAlias: string;
  lockMac: string;
  electricQuantity: number | null;
  hasGateway: boolean;
  featureValue: string | null;
  features: TTLockFeatures | null;
};

export type TTLockLockDetail = TTLockLockSummary & {
  modelNum: string | null;
  hardwareRevision: string | null;
  firmwareRevision: string | null;
  autoLockTime: number | null;
};

export type TTLockGateway = {
  gatewayId: number;
  gatewayMac: string;
  gatewayName: string;
  rssi: number | null;
  isOnline: boolean;
};

export type TTLockPassageModeConfig = {
  advanced?: boolean;
  enabled: boolean;
  isAllDay: boolean;
  startMinutes: number | null;
  endMinutes: number | null;
  weekDays: number[];
};

export type TTLockRecord = {
  recordId: number | null;
  lockId: number | null;
  recordType: number;
  recordTypeLabel: string;
  success: boolean;
  username: string | null;
  electricQuantity: number | null;
  lockDate: number;
  serverDate: number | null;
};

export type TTLockRecordPage = {
  list: TTLockRecord[];
  pageNo: number;
  pageSize: number;
  pages: number;
  total: number;
};

const TTLOCK_ERROR_MESSAGES: Readonly<Record<number, string>> = {
  [-3002]: "门锁网关离线，请检查网关供电与网络连接",
  [-3003]: "门锁网关正忙，请稍后重试",
  [-3006]: "门锁键盘密码数量已达上限",
  [-3009]: "门锁未连接网关或蓝牙信号过弱",
  [-2003]: "门锁不存在，请核对门锁 ID",
  [-2018]: "当前 TTLock 账号没有该门锁的管理员权限",
  [-4043]: "该门锁未开启远程控制功能或型号不支持，请在通通锁 App 门锁设置中开启「远程开锁」",
  [-4067]: "当前门锁不支持此功能",
  [10003]: "TTLock 授权令牌已失效，请重新配置账号凭据",
  [10004]: "TTLock 授权令牌已失效，请重新配置账号凭据",
  [10011]: "TTLock 授权令牌已失效，请重新配置账号凭据",
};

const TTLOCK_RECORD_LABELS: Readonly<Record<number, string>> = {
  1: "App 蓝牙开锁",
  4: "密码开锁",
  7: "IC 卡开锁",
  8: "指纹开锁",
  9: "手环开锁",
  10: "机械钥匙开锁",
  11: "App 蓝牙闭锁",
  12: "网关远程开锁",
  29: "撬锁告警",
  30: "门磁关门",
  31: "门磁开门",
  32: "门内开锁",
  33: "指纹闭锁",
  34: "密码闭锁",
  35: "IC 卡闭锁",
  36: "机械钥匙闭锁",
  37: "遥控器开锁",
  42: "网关远程闭锁",
  43: "门锁状态检查",
  44: "防撬警报解除",
  45: "自动闭锁",
  46: "解锁按键开锁",
  47: "闭锁按键闭锁",
  48: "多次输错密码锁定",
  49: "酒店卡开锁",
  50: "门锁常开事件",
  55: "远程遥控操作",
};

export class TTLockApiError extends Error {
  readonly errcode?: number;
  readonly rawMessage?: string;

  constructor(message: string, errcode?: number, rawMessage?: string) {
    super(message);
    this.name = "TTLockApiError";
    this.errcode = errcode;
    this.rawMessage = rawMessage;
  }
}

/** Normalize a TTLock account password: keep existing 32-char MD5 hex as lowercase, otherwise MD5-hash plaintext. */
export function normalizeTTLockPasswordMd5(value: string): string {
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{32}$/.test(trimmed)) return trimmed.toLowerCase();
  return md5(trimmed);
}

/** Parse TTLock `featureValue` hex bitmask into known hardware capability flags. */
export function parseTTLockFeatures(featureValue: string | number | null | undefined): TTLockFeatures | null {
  let mask: bigint;
  if (typeof featureValue === "number") {
    if (!Number.isFinite(featureValue) || featureValue < 0) return null;
    mask = BigInt(Math.trunc(featureValue));
  } else if (typeof featureValue === "string") {
    const cleaned = featureValue.trim().replace(/^0x/i, "");
    if (!cleaned || !/^[0-9a-fA-F]+$/.test(cleaned)) return null;
    mask = BigInt(`0x${cleaned}`);
  } else {
    return null;
  }
  const hasBit = (bit: number) => ((mask >> BigInt(bit)) & 1n) === 1n;
  return {
    passcode: hasBit(0),
    icCard: hasBit(1),
    fingerprint: hasBit(2),
    remoteUnlock: hasBit(10) || hasBit(14),
    doorSensor: hasBit(13),
    passageMode: hasBit(22),
  };
}

export function ttlockRecordTypeLabel(recordType: number): string {
  return TTLOCK_RECORD_LABELS[recordType] ?? `事件 #${recordType}`;
}

/**
 * Normalize one raw TTLock record from `/v3/lockRecord/list` or callback webhook,
 * explicitly stripping raw `keyboardPwd` so passcodes are never exposed or stored.
 */
export function sanitizeTTLockRecord(raw: unknown): TTLockRecord | null {
  if (!isRecord(raw)) return null;
  const recordType = integerValue(raw.recordType);
  if (recordType === null) return null;
  const rawLockDate = positiveIntValue(raw.lockDate);
  const serverDate = positiveIntValue(raw.serverDate);
  const lockDate = rawLockDate ?? serverDate;
  if (lockDate === null) return null;
  const username = stringValue(raw.username) || null;
  const electricQuantity = batteryValue(raw.electricQuantity);
  return {
    recordId: integerValue(raw.recordId),
    lockId: positiveIntValue(raw.lockId),
    recordType,
    recordTypeLabel: ttlockRecordTypeLabel(recordType),
    success: raw.success === 1 || raw.success === true || raw.success === "1",
    username,
    electricQuantity,
    lockDate,
    serverDate,
  };
}

const lockQueues = new Map<number, Promise<unknown>>();

/** Serialize gateway BLE operations targeting the same `lockId` to reduce `-3003` collisions. */
export function enqueueLockCommand<T>(lockId: number, work: () => Promise<T>): Promise<T> {
  const previous = lockQueues.get(lockId) ?? Promise.resolve();
  const current = previous.then(work, work);
  const cleanup = current.then(
    () => {
      if (lockQueues.get(lockId) === cleanup) lockQueues.delete(lockId);
    },
    () => {
      if (lockQueues.get(lockId) === cleanup) lockQueues.delete(lockId);
    },
  );
  lockQueues.set(lockId, cleanup);
  return current;
}

export class TTLockClient {
  private readonly connection: TTLockConnectionConfig;
  private readonly fetcher: TTLockFetch;
  private readonly now: () => Date;
  private readonly busyRetryDelayMs: number;
  private readonly onConnectionUpdated?: (connection: TTLockConnectionConfig) => Promise<void> | void;

  constructor(input: {
    connection: TTLockConnectionConfig;
    fetcher?: TTLockFetch;
    now?: () => Date;
    busyRetryDelayMs?: number;
    onConnectionUpdated?: (connection: TTLockConnectionConfig) => Promise<void> | void;
  }) {
    this.connection = { ...input.connection };
    this.fetcher = input.fetcher ?? ((url: string | URL | Request, init?: RequestInit) => fetch(url, init));
    this.now = input.now ?? (() => new Date());
    this.busyRetryDelayMs = input.busyRetryDelayMs ?? 1500;
    this.onConnectionUpdated = input.onConnectionUpdated;
  }

  /** Only called with endpoints and parameters from the server's allowlisted management catalog. */
  async getFaceFeatureData(lockId: number, photo: Blob): Promise<string> {
    const result = await enqueueLockCommand(lockId, () => this.requestWithTokenRetry("/v3/face/getFeatureDataByPhoto", { lockId }, { photo }));
    if (typeof result.featureData !== "string" || !result.featureData) throw new TTLockApiError("没有返回人脸特征");
    return result.featureData;
  }

  async remoteRequest(endpoint: string, lockId: number, params: Record<string, string | number> = {}): Promise<Record<string, unknown>> {
    return enqueueLockCommand(lockId, () => this.requestWithTokenRetry(endpoint, { ...params, lockId }, { method: "POST", retryBusy: true }));
  }

  async unlock(lockId: number): Promise<Record<string, unknown>> {
    return enqueueLockCommand(lockId, () =>
      this.requestWithTokenRetry("/v3/lock/unlock", { lockId }, { method: "POST", retryBusy: true }),
    );
  }

  async lock(lockId: number): Promise<Record<string, unknown>> {
    return enqueueLockCommand(lockId, () =>
      this.requestWithTokenRetry("/v3/lock/lock", { lockId }, { method: "POST", retryBusy: true }),
    );
  }

  async queryOpenState(lockId: number): Promise<TTLockOpenState> {
    const response = await enqueueLockCommand(lockId, () =>
      this.requestWithTokenRetry("/v3/lock/queryOpenState", { lockId }, { method: "GET", retryBusy: true }),
    );
    const state = integerValue(response.state);
    if (state === null) {
      throw new TTLockApiError("TTLock 返回了无效的门锁状态。");
    }
    return {
      state,
      status: state === 0 ? "locked" : state === 1 ? "unlocked" : "unknown",
    };
  }

  async queryElectricQuantity(lockId: number): Promise<{ electricQuantity: number }> {
    const response = await enqueueLockCommand(lockId, () =>
      this.requestWithTokenRetry("/v3/lock/queryElectricQuantity", { lockId }, { method: "GET", retryBusy: true }),
    );
    const electricQuantity = batteryValue(response.electricQuantity);
    if (electricQuantity === null) {
      throw new TTLockApiError("TTLock 返回了无效的门锁电量。");
    }
    return { electricQuantity };
  }

  async listLocks(options: { pageNo?: number; pageSize?: number; lockAlias?: string } = {}): Promise<{
    list: TTLockLockSummary[];
    pageNo: number;
    pageSize: number;
    pages: number;
    total: number;
  }> {
    const pageNo = options.pageNo ?? 1;
    const pageSize = options.pageSize ?? 100;
    const response = await this.requestWithTokenRetry(
      "/v3/lock/list",
      {
        pageNo,
        pageSize,
        ...(options.lockAlias ? { lockAlias: options.lockAlias } : {}),
      },
      { method: "GET" },
    );
    const items = Array.isArray(response.list) ? response.list : [];
    const list = items.flatMap((item): TTLockLockSummary[] => {
      const parsed = parseLockSummary(item);
      return parsed ? [parsed] : [];
    });
    return {
      list,
      pageNo: positiveIntValue(response.pageNo) ?? pageNo,
      pageSize: positiveIntValue(response.pageSize) ?? pageSize,
      pages: integerValue(response.pages) ?? 1,
      total: integerValue(response.total) ?? list.length,
    };
  }

  async getLockDetail(lockId: number): Promise<TTLockLockDetail> {
    const response = await this.requestWithTokenRetry("/v3/lock/detail", { lockId }, { method: "GET" });
    const summary = parseLockSummary({ ...response, lockId: response.lockId ?? lockId });
    if (!summary) {
      throw new TTLockApiError("TTLock 返回了无效的门锁详情。");
    }
    return {
      ...summary,
      modelNum: stringValue(response.modelNum) || null,
      hardwareRevision: stringValue(response.hardwareRevision) || null,
      firmwareRevision: stringValue(response.firmwareRevision) || null,
      autoLockTime: integerValue(response.autoLockTime),
    };
  }

  async listGatewaysByLock(lockId: number): Promise<TTLockGateway[]> {
    const response = await this.requestWithTokenRetry("/v3/gateway/listByLock", { lockId }, { method: "POST" });
    const items = Array.isArray(response.list) ? response.list : [];
    return items.flatMap((item): TTLockGateway[] => {
      if (!isRecord(item)) return [];
      const gatewayId = positiveIntValue(item.gatewayId);
      if (gatewayId === null) return [];
      const gatewayMac = stringValue(item.gatewayMac);
      const gatewayName = stringValue(item.gatewayName) || gatewayMac || `Gateway #${gatewayId}`;
      const rssi = integerValue(item.rssi);
      const isOnline = item.isOnline === 1 || item.isOnline === true || item.isOnline === "1";
      return [{ gatewayId, gatewayMac, gatewayName, rssi, isOnline }];
    });
  }

  async listLockRecords(
    lockId: number,
    options: { startDate?: number; endDate?: number; pageNo?: number; pageSize?: number } = {},
  ): Promise<TTLockRecordPage> {
    const pageNo = options.pageNo ?? 1;
    const pageSize = options.pageSize ?? 20;
    const response = await this.requestWithTokenRetry(
      "/v3/lockRecord/list",
      {
        lockId,
        pageNo,
        pageSize,
        ...(options.startDate !== undefined ? { startDate: options.startDate } : {}),
        ...(options.endDate !== undefined ? { endDate: options.endDate } : {}),
      },
      { method: "GET" },
    );
    const items = Array.isArray(response.list) ? response.list : [];
    const list = items.flatMap((item) => {
      const sanitized = sanitizeTTLockRecord(item);
      return sanitized ? [sanitized] : [];
    });
    return {
      list,
      pageNo: positiveIntValue(response.pageNo) ?? pageNo,
      pageSize: positiveIntValue(response.pageSize) ?? pageSize,
      pages: integerValue(response.pages) ?? 1,
      total: integerValue(response.total) ?? list.length,
    };
  }

  async getPassageMode(lockId: number): Promise<TTLockPassageModeConfig> {
    const response = await this.requestWithTokenRetry(
      "/v3/lock/getPassageModeConfiguration",
      { lockId },
      { method: "GET" },
    );
    const enabled = integerValue(response.passageMode) === 1;
    const periods = Array.isArray(response.cyclicConfig) ? response.cyclicConfig : [];
    const first = isRecord(periods[0]) ? periods[0] : {};
    const isAllDay = integerValue(first.isAllDay) !== 2;
    const startMinutes = integerValue(first.startTime);
    const endMinutes = integerValue(first.endTime);
    const weekDays = parseWeekDays(first.weekDays);
    return {
      enabled,
      ...(periods.length > 1 || integerValue(response.autoUnlock) === 1 ? { advanced: true } : {}),
      isAllDay,
      startMinutes: startMinutes !== null && startMinutes >= 0 && startMinutes <= 1439 ? startMinutes : null,
      endMinutes: endMinutes !== null && endMinutes >= 0 && endMinutes <= 1439 ? endMinutes : null,
      weekDays,
    };
  }

  async configPassageMode(lockId: number, config: TTLockPassageModeConfig): Promise<Record<string, unknown>> {
    const weekDays = config.weekDays.length ? config.weekDays : [1, 2, 3, 4, 5, 6, 7];
    return enqueueLockCommand(lockId, () =>
      this.requestWithTokenRetry(
        "/v3/lock/configurePassageMode",
        {
          lockId,
          passageMode: config.enabled ? 1 : 2,
          autoUnlock: 2,
          cyclicConfig: JSON.stringify([{ isAllDay: config.isAllDay ? 1 : 2, startTime: config.startMinutes ?? 0, endTime: config.endMinutes ?? 1439, weekDays }]),
          type: 2,
        },
        { method: "POST", retryBusy: true },
      ),
    );
  }

  async addTemporaryPassword(
    lockId: number,
    password: string,
    name: string,
    startDate = this.now().getTime(),
    endDate = startDate + 180_000,
  ): Promise<{ keyboardPwdId: number }> {
    const response = await enqueueLockCommand(lockId, () =>
      this.requestWithTokenRetry(
        "/v3/keyboardPwd/add",
        {
          lockId,
          keyboardPwd: password,
          keyboardPwdName: name,
          keyboardPwdType: 3,
          startDate,
          endDate,
          addType: 2,
        },
        { method: "POST", retryBusy: true },
      ),
    );
    const keyboardPwdId = response.keyboardPwdId;
    if (typeof keyboardPwdId !== "number") {
      throw new TTLockApiError("TTLock 未返回临时密码 ID。");
    }
    return { keyboardPwdId };
  }

  async createRandomTemporaryPassword(
    lockId: number,
    name: string,
  ): Promise<{ password: string; id: number; expiresAt: string }> {
    const random = crypto.getRandomValues(new Uint32Array(1))[0] % 100_000_000;
    const password = String(random).padStart(8, "0");
    const startDate = this.now().getTime();
    const endDate = startDate + 180_000;
    const result = await this.addTemporaryPassword(lockId, password, name, startDate, endDate);
    return { password, id: result.keyboardPwdId, expiresAt: new Date(endDate).toISOString() };
  }

  private async requestWithTokenRetry(
    endpoint: string,
    params: Record<string, string | number>,
    options: { method?: "GET" | "POST"; retryBusy?: boolean; photo?: Blob } = {},
  ): Promise<Record<string, unknown>> {
    const method = options.method ?? "POST";
    await this.refreshIfNeeded();
    const sendWithTokenRetry = async (): Promise<Record<string, unknown>> => {
      let response = await this.request(endpoint, params, method, options.photo);
      if (isTokenError(response)) {
        await this.renewToken();
        response = await this.request(endpoint, params, method, options.photo);
      }
      return response;
    };
    let response = await sendWithTokenRetry();
    if (options.retryBusy && numericErrcode(response) === -3003) {
      if (this.busyRetryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.busyRetryDelayMs));
      }
      response = await sendWithTokenRetry();
    }
    assertTTLockSuccess(response);
    return response;
  }

  private async request(
    endpoint: string,
    params: Record<string, string | number>,
    method: "GET" | "POST" = "POST",
    photo?: Blob,
  ): Promise<Record<string, unknown>> {
    if (!this.connection.clientId || !this.connection.accessToken) {
      throw new TTLockApiError("TTLock 未配置有效的 clientId 或 access token。");
    }

    const search = new URLSearchParams({
      clientId: this.connection.clientId,
      accessToken: this.connection.accessToken,
      date: String(this.now().getTime()),
      ...Object.fromEntries(Object.entries(params).map(([key, value]) => [key, String(value)])),
    });
    const multipart = photo ? new FormData() : null;
    if (multipart && photo) {
      multipart.append("image", photo, photo.type === "image/png" ? "face.png" : photo.type === "image/bmp" ? "face.bmp" : "face.jpg");
    }
    const baseUrl = this.connection.baseUrl.replace(/\/+$/, "");
    const response =
      method === "GET"
        ? await this.fetcher(`${baseUrl}${endpoint}?${search.toString()}`, { method: "GET" })
        : await this.fetcher(`${baseUrl}${endpoint}${multipart ? `?${search.toString()}` : ""}`, {
            method: "POST",
            headers: multipart ? undefined : { "Content-Type": "application/x-www-form-urlencoded" },
            body: multipart ?? search,
          });
    const raw = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new Error(`TTLock 返回了无效响应（HTTP ${response.status}）。`);
    }
    if (!response.ok) {
      throw new Error(`TTLock 请求失败（HTTP ${response.status}）。`);
    }
    if (!isRecord(json)) throw new Error("TTLock 返回了无效响应。");
    return json;
  }

  private async refreshIfNeeded(): Promise<void> {
    const expiresAt = this.connection.accessTokenExpiresAt;
    if (this.connection.accessToken && (expiresAt == null || expiresAt > this.now().getTime() + 30_000)) return;
    await this.renewToken();
  }

  private async renewToken(): Promise<void> {
    if (!this.connection.clientId) {
      throw new TTLockApiError("TTLock 未配置有效的 clientId。");
    }
    let tokenResponse: Record<string, unknown> | null = null;
    if (this.connection.refreshToken && this.connection.clientSecret) {
      tokenResponse = await requestToken(this.fetcher, this.connection.baseUrl, {
        client_id: this.connection.clientId,
        client_secret: this.connection.clientSecret,
        grant_type: "refresh_token",
        refresh_token: this.connection.refreshToken,
      });
    }
    if (!tokenResponse || !isTokenResponseUsable(tokenResponse)) {
      if (!this.connection.clientSecret || !this.connection.appAccount || !this.connection.appPwd) {
        throw new TTLockApiError("TTLock access token 已失效，且没有可用的 refresh token 或账号密码。");
      }
      tokenResponse = await requestToken(this.fetcher, this.connection.baseUrl, {
        client_id: this.connection.clientId,
        client_secret: this.connection.clientSecret,
        username: this.connection.appAccount,
        password: normalizeTTLockPasswordMd5(this.connection.appPwd),
      });
    }
    assertTTLockSuccess(tokenResponse);
    const accessToken = stringValue(tokenResponse.access_token);
    if (!accessToken) throw new TTLockApiError("TTLock 未返回 access token。");
    const expiresIn = numberValue(tokenResponse.expires_in);
    const nextConnection: TTLockConnectionConfig = {
      ...this.connection,
      accessToken,
      refreshToken: stringValue(tokenResponse.refresh_token) || this.connection.refreshToken,
      accessTokenExpiresAt: expiresIn ? this.now().getTime() + expiresIn * 1000 : null,
    };
    Object.assign(this.connection, nextConnection);
    await this.onConnectionUpdated?.({ ...nextConnection });
  }
}

async function requestToken(
  fetcher: TTLockFetch,
  baseUrl: string,
  params: Record<string, string>,
): Promise<Record<string, unknown>> {
  const response = await fetcher(`${baseUrl.replace(/\/+$/, "")}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const raw = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`TTLock 认证返回了无效响应（HTTP ${response.status}）。`);
  }
  if (!isRecord(json)) throw new Error("TTLock 认证返回了无效响应。");
  return json;
}

function assertTTLockSuccess(response: Record<string, unknown>): void {
  if (isSuccessful(response)) return;
  const code = numericErrcode(response);
  const rawMessage = stringValue(response.errmsg) || stringValue(response.description) || undefined;
  const translated = code !== undefined ? TTLOCK_ERROR_MESSAGES[code] : undefined;
  throw new TTLockApiError(
    translated ?? `TTLock 请求失败${formatApiError(response)}`,
    code,
    rawMessage,
  );
}

function isSuccessful(response: Record<string, unknown>): boolean {
  const code = response.errcode;
  return code === undefined || code === 0 || code === "0";
}

function numericErrcode(response: Record<string, unknown>): number | undefined {
  const code = response.errcode;
  if (typeof code === "number" && Number.isFinite(code)) return code;
  if (typeof code === "string" && /^-?\d+$/.test(code.trim())) return Number(code.trim());
  return undefined;
}

function isTokenError(response: Record<string, unknown>): boolean {
  const code = numericErrcode(response);
  return code === 10003 || code === 10004 || code === 10011;
}

function isTokenResponseUsable(response: Record<string, unknown>): boolean {
  return isSuccessful(response) && Boolean(stringValue(response.access_token));
}

function formatApiError(response: Record<string, unknown>): string {
  const code = response.errcode;
  const message = stringValue(response.errmsg) || stringValue(response.description);
  return `${code !== undefined ? `（${String(code)}）` : ""}${message ? `：${message}` : ""}`;
}

function parseLockSummary(raw: unknown): TTLockLockSummary | null {
  if (!isRecord(raw)) return null;
  const lockId = positiveIntValue(raw.lockId);
  if (lockId === null) return null;
  const lockName = stringValue(raw.lockName) || `Lock ${lockId}`;
  const lockAlias = stringValue(raw.lockAlias) || lockName;
  const lockMac = stringValue(raw.lockMac);
  const featureValue = stringValue(raw.featureValue) || null;
  return {
    lockId,
    lockName,
    lockAlias,
    lockMac,
    electricQuantity: batteryValue(raw.electricQuantity),
    hasGateway: raw.hasGateway === 1 || raw.hasGateway === true || raw.hasGateway === "1",
    featureValue,
    features: parseTTLockFeatures(featureValue),
  };
}

function parseWeekDays(raw: unknown): number[] {
  let values: unknown[] = [];
  if (Array.isArray(raw)) {
    values = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) values = parsed;
    } catch {
      values = [];
    }
  }
  const days = values
    .map((entry) => integerValue(entry))
    .filter((day): day is number => day !== null && day >= 1 && day <= 7);
  return [...new Set(days)].sort((a, b) => a - b);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function integerValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function positiveIntValue(value: unknown): number | null {
  const num = integerValue(value);
  return num !== null && num > 0 ? num : null;
}

function batteryValue(value: unknown): number | null {
  const num = integerValue(value);
  return num !== null && num >= 0 && num <= 100 ? num : null;
}

function md5(value: string): string {
  const data = new TextEncoder().encode(value);
  const bitLength = data.length * 8;
  const blockLength = ((data.length + 9 + 63) >> 6) << 4;
  const words = new Uint32Array(blockLength);
  for (let index = 0; index < data.length; index++) {
    words[index >> 2] |= data[index] << ((index & 3) * 8);
  }
  words[data.length >> 2] |= 0x80 << ((data.length & 3) * 8);
  words[blockLength - 2] = bitLength >>> 0;
  words[blockLength - 1] = Math.floor(bitLength / 0x1_0000_0000);

  let a = 0x67452301;
  let b = 0xefcdab89;
  let c = 0x98badcfe;
  let d = 0x10325476;
  const shift = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const constants = Array.from({ length: 64 }, (_, index) =>
    Math.floor(Math.abs(Math.sin(index + 1)) * 0x1_0000_0000),
  );

  for (let offset = 0; offset < blockLength; offset += 16) {
    let aa = a;
    let bb = b;
    let cc = c;
    let dd = d;
    for (let index = 0; index < 64; index++) {
      let f: number;
      let g: number;
      if (index < 16) {
        f = (bb & cc) | (~bb & dd);
        g = index;
      } else if (index < 32) {
        f = (dd & bb) | (~dd & cc);
        g = (5 * index + 1) % 16;
      } else if (index < 48) {
        f = bb ^ cc ^ dd;
        g = (3 * index + 5) % 16;
      } else {
        f = cc ^ (bb | ~dd);
        g = (7 * index) % 16;
      }
      const next = (aa + f + constants[index] + words[offset + g]) >>> 0;
      const amount = shift[(index >> 4) * 4 + (index % 4)];
      const rotated = ((next << amount) | (next >>> (32 - amount))) >>> 0;
      aa = dd;
      dd = cc;
      cc = bb;
      bb = (bb + rotated) >>> 0;
    }
    a = (a + aa) >>> 0;
    b = (b + bb) >>> 0;
    c = (c + cc) >>> 0;
    d = (d + dd) >>> 0;
  }

  return [a, b, c, d]
    .map((word) =>
      [0, 8, 16, 24]
        .map((shiftValue) => ((word >>> shiftValue) & 0xff).toString(16).padStart(2, "0"))
        .join(""),
    )
    .join("");
}
