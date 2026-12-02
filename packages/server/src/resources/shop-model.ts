import { z } from "zod";
import type { D1DatabaseLike } from "@prism/adapter-d1";
import { logger } from "../log.js";

const log = logger("shop-model");

export const SHOP_MODEL_KEY = "ai.model";

function isSafeModelUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash
      && !/^(localhost|.*\.local|.*\.internal|[\d.]+|\[.*\])$/i.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Normalize user-entered OpenAI-compatible API endpoint into a clean base URL.
 * Strips trailing slashes as well as `/chat/completions` or `/models` suffixes
 * so users never have to type the full completions URL.
 */
export function normalizeModelEndpoint(raw: string): string {
  const u = new URL(raw.trim());
  let path = u.pathname.replace(/\/+$/, "");
  path = path.replace(/\/chat\/completions$/i, "").replace(/\/models$/i, "").replace(/\/+$/, "");
  return `${u.origin}${path}`;
}

/**
 * Resolve the API base prefix used to construct `/chat/completions` and `/models`.
 * Root domains (e.g. `https://ai.neri.moe`) default to `<origin>/v1`, while explicit
 * path prefixes (e.g. `https://ai.neri.moe/v1`, `https://ark.../api/v3`) are kept as-is.
 */
export function resolveModelApiBase(endpoint: string): string {
  const normalized = normalizeModelEndpoint(endpoint);
  const u = new URL(normalized);
  const path = u.pathname.replace(/\/+$/, "");
  return path ? `${u.origin}${path}` : `${u.origin}/v1`;
}

export function resolveChatCompletionsUrl(endpoint: string): string {
  return `${resolveModelApiBase(endpoint)}/chat/completions`;
}

export function resolveModelsUrl(endpoint: string): string {
  return `${resolveModelApiBase(endpoint)}/models`;
}

export const DEFAULT_SHOP_MODEL_MAX_TOKENS = 32768;
export const MIN_SHOP_MODEL_MAX_TOKENS = 256;
export const MAX_SHOP_MODEL_MAX_TOKENS = 262144;

export const DEFAULT_SHOP_MODEL_CONTEXT_WINDOW = 262144;
export const MIN_SHOP_MODEL_CONTEXT_WINDOW = 1024;
export const MAX_SHOP_MODEL_CONTEXT_WINDOW = 2097152;

export const shopModelMaxTokensSchema = z.number()
  .int("最大输出 Token 必须为整数")
  .min(MIN_SHOP_MODEL_MAX_TOKENS, `最大输出 Token 不能少于 ${MIN_SHOP_MODEL_MAX_TOKENS}`)
  .max(MAX_SHOP_MODEL_MAX_TOKENS, `最大输出 Token 不能超过 ${MAX_SHOP_MODEL_MAX_TOKENS}`);

export const shopModelContextWindowSchema = z.number()
  .int("上下文窗口必须为整数")
  .min(MIN_SHOP_MODEL_CONTEXT_WINDOW, `上下文窗口不能少于 ${MIN_SHOP_MODEL_CONTEXT_WINDOW}`)
  .max(MAX_SHOP_MODEL_CONTEXT_WINDOW, `上下文窗口不能超过 ${MAX_SHOP_MODEL_CONTEXT_WINDOW}`);

export function resolveShopModelContextWindow(contextWindow?: number): number {
  return contextWindow ?? DEFAULT_SHOP_MODEL_CONTEXT_WINDOW;
}

export function resolveShopModelMaxTokens(maxTokens?: number, contextWindow?: number): number {
  const raw = maxTokens ?? DEFAULT_SHOP_MODEL_MAX_TOKENS;
  return contextWindow === undefined ? raw : Math.min(raw, contextWindow);
}

export const modelEndpointSchema = z.string().trim().url("请输入有效的 HTTPS 接口地址").max(2000)
  .refine(isSafeModelUrl, "接口地址必须为公网 HTTPS 地址，且不能包含账号密码或查询参数")
  .transform(normalizeModelEndpoint);

export const shopModelBaseSchema = z.object({
  endpoint: modelEndpointSchema,
  model: z.string().trim().min(1, "请填写或选择模型名称").max(200),
  apiKey: z.string().trim().min(1, "请填写 API Key").max(4000),
  maxTokens: shopModelMaxTokensSchema.optional(),
  contextWindow: shopModelContextWindowSchema.optional(),
});

export const shopModelSchema = shopModelBaseSchema.refine(
  (value) => resolveShopModelMaxTokens(value.maxTokens) <= resolveShopModelContextWindow(value.contextWindow),
  { message: "最大输出 Token 不能超过上下文窗口", path: ["maxTokens"] },
);

export async function readShopModel(db: D1DatabaseLike, shopId: string) {
  const row = await db.prepare("SELECT value_json FROM app_settings WHERE shop_id=? AND key=?")
    .bind(shopId, SHOP_MODEL_KEY)
    .first<{ value_json: string }>();
  return row ? shopModelSchema.parse(JSON.parse(row.value_json)) : null;
}

export type ShopModel = z.infer<typeof shopModelSchema>;
export type ModelMessage = {
  role: "system" | "user" | "assistant";
  content: string | Array<
    { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }
  >;
};

export type ShopModelListItem = {
  id: string;
  ownedBy?: string;
};

export type ShopModelTestResult = {
  ok: boolean;
  model: string;
  endpoint: string;
  latencyMs: number;
  reply?: string;
  error?: string;
};

export class ShopModelError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "ShopModelError";
    this.status = status;
  }
}

async function extractUpstreamError(response: Response): Promise<string> {
  const fallback = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
  try {
    const raw = (await response.text()).slice(0, 2000).trim();
    if (!raw) return fallback;
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown };
      const msg = typeof parsed.error === "string"
        ? parsed.error
        : typeof parsed.error?.message === "string"
          ? parsed.error.message
          : typeof parsed.message === "string"
            ? parsed.message
            : "";
      if (msg.trim()) return `HTTP ${response.status}: ${msg.trim().slice(0, 220)}`;
    } catch {
      // Non-JSON error body (e.g. HTML gateway error)
    }
    if (raw.startsWith("<")) return fallback;
    return `HTTP ${response.status}: ${raw.slice(0, 220)}`;
  } catch {
    return fallback;
  }
}

function extractMessageContent(data: unknown): { content: string | null; reasoningOnly: boolean } {
  const choice = (data as { choices?: Array<{ message?: { content?: unknown; reasoning_content?: unknown } }> })?.choices?.[0];
  const message = choice?.message;
  if (!message) return { content: null, reasoningOnly: false };
  const raw = message.content;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed) return { content: trimmed, reasoningOnly: false };
  } else if (Array.isArray(raw)) {
    const joined = raw
      .map((part) => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : ""))
      .join("")
      .trim();
    if (joined) return { content: joined, reasoningOnly: false };
  }
  const hasReasoning = typeof message.reasoning_content === "string" && message.reasoning_content.trim().length > 0;
  return { content: null, reasoningOnly: hasReasoning };
}

function describeFetchError(error: unknown): string {
  if (error instanceof ShopModelError) return error.message;
  if (error instanceof DOMException && error.name === "TimeoutError") return "请求超时，请检查接口地址或网络连通性";
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "请求超时，请检查接口地址或网络连通性";
    if (/redirect/i.test(error.message)) return "接口返回了重定向，请确认填写的是最终的 HTTPS API 地址";
    return error.message.slice(0, 220);
  }
  return "无法连接到大模型服务";
}

export type CompleteShopModelOptions = {
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
};

/** Shared shop-level Chat Completions transport. Credentials never reach player clients. */
export async function completeShopModel(
  config: ShopModel,
  messages: ModelMessage[],
  options: CompleteShopModelOptions = {},
): Promise<string> {
  const url = resolveChatCompletionsUrl(config.endpoint);
  const body: Record<string, unknown> = {
    model: config.model,
    max_tokens: resolveShopModelMaxTokens(
      options.maxTokens ?? config.maxTokens,
      resolveShopModelContextWindow(config.contextWindow),
    ),
    messages,
  };
  if (options.temperature !== undefined) {
    body.temperature = options.temperature;
  } else {
    body.temperature = 0;
  }
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? 45000),
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    const message = describeFetchError(error);
    log.warn("model request failed", { url, model: config.model, error: message });
    throw new ShopModelError(message);
  }
  if (response.status >= 300 && response.status < 400) {
    const detail = `接口返回了重定向（HTTP ${response.status}），请确认填写的是最终的 HTTPS API 地址`;
    log.warn("model request redirected", { url, model: config.model, status: response.status });
    throw new ShopModelError(detail, response.status);
  }
  if (!response.ok) {
    const detail = await extractUpstreamError(response);
    log.warn("model request returned error status", { url, model: config.model, status: response.status, detail });
    throw new ShopModelError(detail, response.status);
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new ShopModelError("接口返回的不是有效的 JSON，请检查接口地址是否正确");
  }
  const { content, reasoningOnly } = extractMessageContent(data);
  if (!content) {
    if (reasoningOnly) throw new ShopModelError("模型思考内容占满了输出上限，未返回正文");
    throw new ShopModelError("模型响应中未包含文本内容");
  }
  return content;
}

/** Fetch available models from an OpenAI-compatible `/models` endpoint. */
export async function listShopModels(config: { endpoint: string; apiKey: string }): Promise<{
  models: ShopModelListItem[];
  endpoint: string;
}> {
  const url = resolveModelsUrl(config.endpoint);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
      headers: {
        accept: "application/json",
        authorization: `Bearer ${config.apiKey}`,
      },
    });
  } catch (error) {
    const message = describeFetchError(error);
    log.warn("list models failed", { url, error: message });
    throw new ShopModelError(message);
  }
  if (response.status >= 300 && response.status < 400) {
    const detail = `接口返回了重定向（HTTP ${response.status}），请确认填写的是最终的 HTTPS API 地址`;
    log.warn("list models redirected", { url, status: response.status });
    throw new ShopModelError(detail, response.status);
  }
  if (!response.ok) {
    const detail = await extractUpstreamError(response);
    log.warn("list models returned error status", { url, status: response.status, detail });
    throw new ShopModelError(detail, response.status);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ShopModelError("模型列表接口返回的不是有效的 JSON，请检查接口地址");
  }
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { data?: unknown })?.data)
      ? (payload as { data: unknown[] }).data
      : Array.isArray((payload as { models?: unknown })?.models)
        ? (payload as { models: unknown[] }).models
        : null;
  if (!rawList) {
    throw new ShopModelError("模型列表响应格式不受支持（缺少 data 数组）");
  }
  const seen = new Set<string>();
  const models: ShopModelListItem[] = [];
  for (const item of rawList) {
    const id = typeof item === "string"
      ? item.trim()
      : item && typeof item === "object" && "id" in item && typeof item.id === "string"
        ? item.id.trim()
        : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const ownedBy = item && typeof item === "object" && "owned_by" in item && typeof item.owned_by === "string"
      ? item.owned_by.trim() || undefined
      : undefined;
    models.push(ownedBy ? { id, ownedBy } : { id });
    if (models.length >= 500) break;
  }
  models.sort((a, b) => a.id.localeCompare(b.id, undefined, { sensitivity: "base" }));
  return { models, endpoint: url };
}

/** Quick connectivity & model availability test for the merchant settings page. */
export async function testShopModel(config: ShopModel): Promise<ShopModelTestResult> {
  const url = resolveChatCompletionsUrl(config.endpoint);
  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: resolveShopModelMaxTokens(
          config.maxTokens,
          resolveShopModelContextWindow(config.contextWindow),
        ),
        messages: [{ role: "user", content: "Reply with OK only." }],
      }),
    });
  } catch (error) {
    const message = describeFetchError(error);
    log.warn("model quick test failed", { url, model: config.model, error: message });
    return { ok: false, model: config.model, endpoint: url, latencyMs: Date.now() - startedAt, error: message };
  }
  const latencyMs = Date.now() - startedAt;
  if (response.status >= 300 && response.status < 400) {
    const detail = `接口返回了重定向（HTTP ${response.status}），请确认填写的是最终的 HTTPS API 地址`;
    log.warn("model quick test redirected", { url, model: config.model, status: response.status });
    return { ok: false, model: config.model, endpoint: url, latencyMs, error: detail };
  }
  if (!response.ok) {
    const detail = await extractUpstreamError(response);
    log.warn("model quick test returned error status", { url, model: config.model, status: response.status, detail });
    return { ok: false, model: config.model, endpoint: url, latencyMs, error: detail };
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { ok: false, model: config.model, endpoint: url, latencyMs, error: "接口返回的不是有效的 JSON，请检查接口地址是否正确" };
  }
  const { content, reasoningOnly } = extractMessageContent(data);
  if (!content) {
    return {
      ok: false,
      model: config.model,
      endpoint: url,
      latencyMs,
      error: reasoningOnly ? "模型仅返回了思考内容而未输出正文" : "模型响应中未包含文本内容",
    };
  }
  const resolvedModel = typeof (data as { model?: unknown })?.model === "string" && (data as { model: string }).model.trim()
    ? (data as { model: string }).model.trim()
    : config.model;
  return {
    ok: true,
    model: resolvedModel,
    endpoint: url,
    latencyMs,
    reply: content.slice(0, 200),
  };
}
