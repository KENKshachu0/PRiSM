/**
 * Tencent QQ Official Bot OpenAPI v2 HTTP client (stateless Worker-friendly).
 */
import { logger } from "../../log.js";

const log = logger("qq-bot");

export const QQ_BOT_PROVIDER = "qqbot";
export const QQ_BOT_API_ORIGIN = "https://api.bot.qq.com";
export const QQ_BOT_SANDBOX_API_ORIGIN = "https://sandbox.api.sgroup.qq.com";
export const QQ_BOT_TOKEN_URL = "https://api.bot.qq.com/app/getAppAccessToken";

/** Refresh access_token when remaining TTL is at or below 60 seconds (per official QQ Bot docs). */
const TOKEN_REFRESH_BUFFER_MS = 60_000;

/** Return true if QQ OpenAPI indicates the cached access_token was rejected or expired early. */
function isQqAuthTokenExpiredError(status: number, errCode?: number): boolean {
  return status === 401 || errCode === 11244 || errCode === 11242;
}

type CachedToken = { accessToken: string; expiresAt: number };
const tokenCache = new Map<string, CachedToken>();

/** Clear in-isolate access_token cache (for tests). */
export function clearQqTokenCache(): void {
  tokenCache.clear();
}

export class QqBotApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: number,
    public readonly traceId?: string,
  ) {
    super(message);
    this.name = "QqBotApiError";
  }
}

export type QqMarkdownPayload = {
  content: string;
  force_verify_image_resource?: boolean;
};

export type QqKeyboardButton = {
  id?: string;
  render_data: {
    label: string;
    visited_label: string;
    /** 0: grey outline, 1: blue outline, 3: white bg + red text, 4: blue bg + white text. */
    style: 0 | 1 | 3 | 4;
  };
  action: {
    /** 0: link/scheme, 1: callback (INTERACTION_CREATE), 2: command insert/send. */
    type: 0 | 1 | 2;
    permission: {
      /** 0: specify users, 1: admins only, 2: everyone, 3: specify roles (guild only). */
      type: 0 | 1 | 2 | 3;
      specify_user_ids?: string[];
      specify_role_ids?: string[];
    };
    data: string;
    unsupport_tips?: string;
    enter?: boolean;
    reply?: boolean;
    anchor?: number;
    modal?: {
      content: string;
      confirm_text?: string;
      cancel_text?: string;
    };
  };
  group_id?: string;
};

export type QqKeyboardRow = {
  buttons: QqKeyboardButton[];
};

export type QqKeyboardPayload =
  | { id: string }
  | { content: { rows: QqKeyboardRow[] } };

export type QqMediaPayload = {
  file_info: string;
};

export type QqInputNotifyPayload = {
  input_type: 1;
  input_second?: number;
};

export type QqCardPayload = {
  type: "tuwen";
  content: {
    title: string;
    description: string;
    url: string;
    pic_url: string;
  };
};

export type QqSendMessageInput = {
  msgType?: 0 | 2 | 6 | 7 | 8;
  content?: string;
  markdown?: QqMarkdownPayload;
  keyboard?: QqKeyboardPayload;
  media?: QqMediaPayload;
  inputNotify?: QqInputNotifyPayload;
  card?: QqCardPayload;
  msgId?: string;
  msgSeq?: number;
  eventId?: string;
  /** C2C wakeup message flag (mutually exclusive with msgId / eventId). */
  isWakeup?: boolean;
};

export type QqRichMessageInput = {
  text: string;
  markdown: string;
  keyboard?: QqKeyboardPayload;
  msgId?: string;
  eventId?: string;
  nextSeq?: () => number;
  isWakeup?: boolean;
};

export type QqUploadFileInput = {
  /** 1: image (png/jpg), 2: video (mp4), 3: voice (silk), 4: file. */
  fileType: 1 | 2 | 3 | 4;
  url?: string;
  fileData?: string;
  fileName?: string;
  srvSendMsg?: boolean;
};

export type QqUploadFileResult = {
  file_uuid?: string;
  file_info: string;
  ttl?: number;
  id?: string;
};

export type QqSendMessageResult = {
  id?: string;
  timestamp?: string;
};

export type QqPanelScope = "c2c" | "group" | "channel" | "dm";

export type QqPanelItem = {
  type: "command" | "link";
  name: string;
  desc?: string;
  only_admin?: boolean;
  link?: string;
};

export type QqPanelConfig = {
  items: QqPanelItem[];
  remark?: string;
  version?: number;
};

export type QqPanelRecord = {
  panel_id: string;
  scope: QqPanelScope;
  target_type: "all" | "specific";
  panel: QqPanelConfig;
  version?: number;
  user_openids?: string[];
  group_openids?: string[];
};

export type QqGroupInfo = {
  group_openid?: string;
  group_name?: string;
  group_member_num?: number;
};

export type QqDestination =
  | { kind: "group"; openId: string }
  | { kind: "private"; openId: string };

/** Parse a PRiSM destination (`qqbot:<group_openid>`, `qqbot:group:<group_openid>`, `qqbot:private:<user_openid>`). */
export function parseQqDestination(destination: string): QqDestination | null {
  const trimmed = destination.trim();
  if (!trimmed.startsWith(`${QQ_BOT_PROVIDER}:`)) return null;
  const rest = trimmed.slice(QQ_BOT_PROVIDER.length + 1).trim();
  if (!rest) return null;
  if (rest.startsWith("private:")) {
    const openId = rest.slice("private:".length).trim();
    return openId ? { kind: "private", openId } : null;
  }
  if (rest.startsWith("group:")) {
    const openId = rest.slice("group:".length).trim();
    return openId ? { kind: "group", openId } : null;
  }
  return { kind: "group", openId: rest };
}

export type QqFetchFn = (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1],
) => Promise<Response>;

export type QqOpenApiOptions = {
  appId: string;
  clientSecret: string;
  sandbox?: boolean;
  fetch?: QqFetchFn;
  now?: () => number;
};

function stripQqExternalMarkdownLinks(markdown: string): string {
  return markdown
    .replace(/\s*·?\s*\[(?:后台|打开后台|打开店铺网页|打开商家后台|前往网页充值|前往网页获取绑定码|网页自助绑定|网页结账)\]\(https?:\/\/[^)]+\)/g, "")
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "$1")
    .trim();
}

export function stripQqPlainTextUrls(text: string): string {
  const cleaned = text
    .replace(/https?:\/\/[^\s\])）】>]+/gi, "")
    .replace(/[：:]\s*$/gm, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned || text.replace(/https?:\/\/\S+/gi, "[链接]").trim();
}

function stripQqKeyboardUrlButtons(keyboard: QqKeyboardPayload): QqKeyboardPayload | null {
  if (!("content" in keyboard)) return null;
  let removed = false;
  const rows: QqKeyboardRow[] = [];
  for (const row of keyboard.content.rows) {
    const kept = row.buttons.filter((btn) => {
      if (btn.action.type === 0) {
        removed = true;
        return false;
      }
      return true;
    });
    if (kept.length > 0) rows.push({ buttons: kept });
  }
  if (!removed || rows.length === 0) return null;
  return { content: { rows } };
}

export class QqBotOpenApiClient {
  private readonly apiOrigin: string;
  private readonly fetchImpl: QqFetchFn;
  private readonly now: () => number;

  constructor(private readonly options: QqOpenApiOptions) {
    this.apiOrigin = options.sandbox ? QQ_BOT_SANDBOX_API_ORIGIN : QQ_BOT_API_ORIGIN;
    // Wrap `globalThis.fetch` so calling `this.fetchImpl(...)` in Cloudflare Workers
    // does not bind `this` to the client instance (which throws `Illegal invocation`).
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? (() => Date.now());
  }

  private tokenCacheKey(): string {
    return `${this.options.appId}\u0000${this.options.clientSecret}`;
  }

  /** Clear cached `access_token` for this `appId` + `clientSecret`. */
  invalidateAccessToken(): void {
    tokenCache.delete(this.tokenCacheKey());
  }

  /** Fetch or reuse a cached `access_token` for this `appId` + `clientSecret`. */
  async getAccessToken(options?: { forceRefresh?: boolean }): Promise<string> {
    const cacheKey = this.tokenCacheKey();
    if (options?.forceRefresh) {
      tokenCache.delete(cacheKey);
    }
    const now = this.now();
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt - now > TOKEN_REFRESH_BUFFER_MS) {
      return cached.accessToken;
    }

    const response = await this.fetchImpl(QQ_BOT_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        appId: this.options.appId,
        clientSecret: this.options.clientSecret,
      }),
    });
    const data = (await response.json().catch(() => null)) as
      | { access_token?: string; expires_in?: number | string; code?: number; message?: string }
      | null;

    // Official QQ Bot docs: business errors may still return HTTP 200 with a non-zero `code`.
    if (!response.ok || (data?.code !== undefined && data.code !== 0) || !data?.access_token) {
      throw new QqBotApiError(
        data?.message || `Failed to obtain QQ Bot access_token (HTTP ${response.status})`,
        response.status,
        data?.code,
      );
    }

    const expiresInSec = Math.max(60, Number(data.expires_in) || 7200);
    tokenCache.set(cacheKey, {
      accessToken: data.access_token,
      expiresAt: now + expiresInSec * 1000,
    });
    return data.access_token;
  }

  private async postMessage(path: string, input: QqSendMessageInput): Promise<QqSendMessageResult> {
    const msgType =
      input.msgType ??
      (input.inputNotify ? 6 : input.media ? 7 : input.card ? 8 : input.markdown ? 2 : 0);

    const body: Record<string, unknown> = {
      msg_type: msgType,
    };

    if (msgType === 2) {
      // Official QQ Bot docs: when `markdown` is set, `content` must be omitted/empty.
      body.markdown = input.markdown;
      if (input.keyboard) body.keyboard = input.keyboard;
    } else if (msgType === 6) {
      body.input_notify = input.inputNotify ?? { input_type: 1, input_second: 15 };
    } else if (msgType === 7) {
      body.media = input.media;
    } else if (msgType === 8) {
      body.card = input.card;
    } else {
      body.content = input.content ?? "";
      if (input.keyboard) body.keyboard = input.keyboard;
    }

    if (input.isWakeup) {
      body.is_wakeup = true;
    } else if (input.msgId) {
      body.msg_id = input.msgId;
      body.msg_seq = input.msgSeq ?? 1;
    } else if (input.eventId) {
      body.event_id = input.eventId;
      body.msg_seq = input.msgSeq ?? 1;
    }

    return this.requestJson<QqSendMessageResult>("POST", path, body);
  }

  /**
   * Send a rich Markdown + optional Keyboard message with automatic graceful degradation:
   * 1. Custom Markdown + Keyboard (if keyboard provided, stripping URL buttons if rejected)
   * 2. Custom Markdown only (stripping external URLs once if not already stripped)
   * 3. Plain text `msg_type = 0` (stripping external URLs if rejected or if `msg_seq` is at 5)
   */
  private async sendRichMessage(path: string, input: QqRichMessageInput): Promise<QqSendMessageResult> {
    const seq = () => (input.nextSeq ? input.nextSeq() : 1);
    const hasPassiveRef = Boolean(input.msgId || input.eventId);
    const passive = input.isWakeup
      ? { isWakeup: true as const }
      : input.msgId
        ? { msgId: input.msgId }
        : input.eventId
          ? { eventId: input.eventId }
          : {};
    const strippedMd = stripQqExternalMarkdownLinks(input.markdown);
    const mdHasLinks = strippedMd !== input.markdown;
    const callbackOnlyKeyboard = input.keyboard ? stripQqKeyboardUrlButtons(input.keyboard) : null;
    let markdownAlreadyStripped = false;

    if (input.keyboard) {
      try {
        return await this.postMessage(path, {
          msgType: 2,
          markdown: { content: input.markdown },
          keyboard: input.keyboard,
          ...passive,
          ...(hasPassiveRef ? { msgSeq: seq() } : {}),
        });
      } catch (error) {
        if (!(error instanceof QqBotApiError)) throw error;
        if (callbackOnlyKeyboard) {
          markdownAlreadyStripped = true;
          try {
            return await this.postMessage(path, {
              msgType: 2,
              markdown: { content: strippedMd },
              keyboard: callbackOnlyKeyboard,
              ...passive,
              ...(hasPassiveRef ? { msgSeq: seq() } : {}),
            });
          } catch (retryError) {
            if (!(retryError instanceof QqBotApiError)) throw retryError;
          }
        }
        log.warn("QQ Bot markdown+keyboard send failed; falling back to markdown without keyboard", {
          event: "qq_bot_keyboard_fallback",
          path,
          status: error.status,
          code: error.code,
          reason: error.message,
        });
      }
    }

    try {
      return await this.postMessage(path, {
        msgType: 2,
        markdown: { content: markdownAlreadyStripped ? strippedMd : input.markdown },
        ...passive,
        ...(hasPassiveRef ? { msgSeq: seq() } : {}),
      });
    } catch (error) {
      if (!(error instanceof QqBotApiError)) throw error;
      if (!markdownAlreadyStripped && mdHasLinks) {
        markdownAlreadyStripped = true;
        try {
          return await this.postMessage(path, {
            msgType: 2,
            markdown: { content: strippedMd },
            ...passive,
            ...(hasPassiveRef ? { msgSeq: seq() } : {}),
          });
        } catch (retryError) {
          if (!(retryError instanceof QqBotApiError)) throw retryError;
        }
      }
      log.warn("QQ Bot markdown send failed; falling back to plain text", {
        event: "qq_bot_markdown_fallback",
        path,
        status: error.status,
        code: error.code,
        reason: error.message,
      });
    }

    const strippedText = stripQqPlainTextUrls(input.text);
    const textHasLinks = strippedText !== input.text.trim();
    const plainSeq = hasPassiveRef ? seq() : undefined;
    if (plainSeq !== undefined && plainSeq >= 5 && textHasLinks) {
      return this.postMessage(path, {
        msgType: 0,
        content: strippedText,
        ...passive,
        msgSeq: plainSeq,
      });
    }
    try {
      return await this.postMessage(path, {
        msgType: 0,
        content: input.text,
        ...passive,
        ...(plainSeq !== undefined ? { msgSeq: plainSeq } : {}),
      });
    } catch (plainError) {
      if (!(plainError instanceof QqBotApiError) || !textHasLinks || (plainSeq !== undefined && plainSeq >= 5)) {
        throw plainError;
      }
      return this.postMessage(path, {
        msgType: 0,
        content: strippedText,
        ...passive,
        ...(hasPassiveRef ? { msgSeq: seq() } : {}),
      });
    }
  }

  /** Send a group message (`POST /v2/groups/{group_openid}/messages`). */
  async sendGroupMessage(groupOpenId: string, input: QqSendMessageInput): Promise<QqSendMessageResult> {
    return this.postMessage(`/v2/groups/${encodeURIComponent(groupOpenId)}/messages`, input);
  }

  /** Send a C2C private message (`POST /v2/users/{user_openid}/messages`). */
  async sendPrivateMessage(userOpenId: string, input: QqSendMessageInput): Promise<QqSendMessageResult> {
    return this.postMessage(`/v2/users/${encodeURIComponent(userOpenId)}/messages`, input);
  }

  /** Send a rich group message (Markdown + optional Keyboard) with automatic fallback. */
  async sendRichGroupMessage(groupOpenId: string, input: QqRichMessageInput): Promise<QqSendMessageResult> {
    return this.sendRichMessage(`/v2/groups/${encodeURIComponent(groupOpenId)}/messages`, input);
  }

  /** Send a rich C2C private message (Markdown + optional Keyboard) with automatic fallback. */
  async sendRichPrivateMessage(userOpenId: string, input: QqRichMessageInput): Promise<QqSendMessageResult> {
    return this.sendRichMessage(`/v2/users/${encodeURIComponent(userOpenId)}/messages`, input);
  }

  /** Send C2C "typing" indicator (`msg_type = 6`, `input_notify`). */
  async sendPrivateInputNotify(
    userOpenId: string,
    input: { msgId?: string; eventId?: string; msgSeq?: number; inputSecond?: number } = {},
  ): Promise<QqSendMessageResult> {
    return this.postMessage(`/v2/users/${encodeURIComponent(userOpenId)}/messages`, {
      msgType: 6,
      inputNotify: { input_type: 1, input_second: Math.min(60, Math.max(1, input.inputSecond ?? 15)) },
      msgId: input.msgId,
      eventId: input.eventId,
      msgSeq: input.msgSeq,
    });
  }

  /**
   * Acknowledge an `INTERACTION_CREATE` callback button event (`PUT /interactions/{interaction_id}`).
   * Must be called within 3 seconds so the client button stops spinning.
   */
  async respondInteraction(
    interactionId: string,
    code: 0 | 1 | 2 | 3 | 4 | 5 = 0,
  ): Promise<void> {
    const cleanId = interactionId.replace(/^INTERACTION_CREATE:/, "").trim();
    if (!cleanId) return;
    await this.requestJson<Record<string, unknown>>(
      "PUT",
      `/interactions/${encodeURIComponent(cleanId)}`,
      { code },
    );
  }

  /** Upload rich media to a group (`POST /v2/groups/{group_openid}/files`). */
  async uploadGroupFile(groupOpenId: string, input: QqUploadFileInput): Promise<QqUploadFileResult> {
    return this.requestJson<QqUploadFileResult>(
      "POST",
      `/v2/groups/${encodeURIComponent(groupOpenId)}/files`,
      {
        file_type: input.fileType,
        srv_send_msg: input.srvSendMsg ?? false,
        ...(input.url ? { url: input.url } : {}),
        ...(input.fileData ? { file_data: input.fileData } : {}),
        ...(input.fileName ? { file_name: input.fileName } : {}),
      },
    );
  }

  /** Upload rich media to a C2C user (`POST /v2/users/{user_openid}/files`). */
  async uploadPrivateFile(userOpenId: string, input: QqUploadFileInput): Promise<QqUploadFileResult> {
    return this.requestJson<QqUploadFileResult>(
      "POST",
      `/v2/users/${encodeURIComponent(userOpenId)}/files`,
      {
        file_type: input.fileType,
        srv_send_msg: input.srvSendMsg ?? false,
        ...(input.url ? { url: input.url } : {}),
        ...(input.fileData ? { file_data: input.fileData } : {}),
        ...(input.fileName ? { file_name: input.fileName } : {}),
      },
    );
  }

  /** Send to a PRiSM bot destination string (`qqbot:...`). */
  async sendToDestination(
    destination: string,
    input: QqSendMessageInput,
  ): Promise<QqSendMessageResult | null> {
    const parsed = parseQqDestination(destination);
    if (!parsed) return null;
    if (parsed.kind === "private") {
      return this.sendPrivateMessage(parsed.openId, input);
    }
    return this.sendGroupMessage(parsed.openId, input);
  }

  /** Send a rich Markdown + optional Keyboard message to a PRiSM bot destination with fallback. */
  async sendRichToDestination(
    destination: string,
    input: QqRichMessageInput,
  ): Promise<QqSendMessageResult | null> {
    const parsed = parseQqDestination(destination);
    if (!parsed) return null;
    if (parsed.kind === "private") {
      return this.sendRichPrivateMessage(parsed.openId, input);
    }
    return this.sendRichGroupMessage(parsed.openId, input);
  }

  private async requestJson<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
    const serializedBody = body !== undefined ? JSON.stringify(body) : undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getAccessToken({ forceRefresh: attempt > 0 });
      const response = await this.fetchImpl(`${this.apiOrigin}${path}`, {
        method,
        headers: {
          authorization: `QQBot ${token}`,
          ...(serializedBody !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
        },
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      });
      const data = (await response.json().catch(() => null)) as
        | (Record<string, unknown> & { err_code?: number; code?: number; message?: string; trace_id?: string })
        | null;
      const errCode = data?.err_code ?? data?.code;
      if (!response.ok || (errCode !== undefined && errCode !== 0)) {
        if (attempt === 0 && isQqAuthTokenExpiredError(response.status, errCode)) {
          this.invalidateAccessToken();
          continue;
        }
        throw new QqBotApiError(
          data?.message || `QQ Bot OpenAPI ${method} ${path} failed (HTTP ${response.status})`,
          response.status,
          errCode,
          data?.trace_id ?? response.headers.get("x-tps-trace-id") ?? undefined,
        );
      }
      return (data ?? {}) as T;
    }
    throw new QqBotApiError(`QQ Bot OpenAPI ${method} ${path} failed after token refresh`, 401);
  }

  /** Fetch basic group info (`GET /v2/groups/{group_openid}/info`); returns `null` when not whitelisted. */
  async getGroupInfo(groupOpenId: string): Promise<QqGroupInfo | null> {
    try {
      return await this.requestJson<QqGroupInfo>(
        "GET",
        `/v2/groups/${encodeURIComponent(groupOpenId)}/info`,
      );
    } catch {
      return null;
    }
  }

  /** List command panels for a scope (`GET /v2/panels?scope=...`). */
  async listCommandPanels(scope: QqPanelScope, limit = 50): Promise<QqPanelRecord[]> {
    const data = await this.requestJson<{ records?: QqPanelRecord[] }>(
      "GET",
      `/v2/panels?scope=${encodeURIComponent(scope)}&limit=${limit}`,
    );
    return Array.isArray(data.records) ? data.records : [];
  }

  /** Fetch a single command panel including its `user_openids` / `group_openids` (`GET /v2/panels/{panel_id}`). */
  async getCommandPanel(panelId: string): Promise<QqPanelRecord> {
    return this.requestJson<QqPanelRecord>("GET", `/v2/panels/${encodeURIComponent(panelId)}`);
  }

  /** Create a command panel (`POST /v2/panels`). */
  async createCommandPanel(input: {
    scope: QqPanelScope;
    target_type?: "all" | "specific";
    user_openids?: string[];
    group_openids?: string[];
    panel: QqPanelConfig;
  }): Promise<{ panel_id: string }> {
    const body: Record<string, unknown> = {
      scope: input.scope,
      target_type: input.target_type ?? "all",
      panel: input.panel,
    };
    if (input.user_openids?.length) body.user_openids = input.user_openids;
    if (input.group_openids?.length) body.group_openids = input.group_openids;
    return this.requestJson<{ panel_id: string }>("POST", "/v2/panels", body);
  }

  /** Update an existing command panel (`PUT /v2/panels/{panel_id}`). */
  async updateCommandPanel(panelId: string, panel: QqPanelConfig): Promise<{ version?: number }> {
    return this.requestJson<{ version?: number }>("PUT", `/v2/panels/${encodeURIComponent(panelId)}`, { panel });
  }

  /** Add or remove target users/groups for a `specific` panel (`PUT /v2/panels/{panel_id}/target`). */
  async updateCommandPanelTargets(
    panelId: string,
    input: { op: "add" | "del"; user_openids?: string[]; group_openids?: string[] },
  ): Promise<void> {
    const body: Record<string, unknown> = { op: input.op };
    if (input.user_openids?.length) body.user_openids = input.user_openids;
    if (input.group_openids?.length) body.group_openids = input.group_openids;
    await this.requestJson<Record<string, unknown>>(
      "PUT",
      `/v2/panels/${encodeURIComponent(panelId)}/target`,
      body,
    );
  }

  /** Delete an existing command panel (`DELETE /v2/panels/{panel_id}`). */
  async deleteCommandPanel(panelId: string): Promise<void> {
    await this.requestJson<Record<string, unknown>>("DELETE", `/v2/panels/${encodeURIComponent(panelId)}`);
  }
}

/**
 * Upload and deliver image attachments (`file_type = 1`) via a QQ Official Bot client.
 * Individual image failures are forwarded to `onError` (or logged) without aborting remaining images.
 */
export async function sendQqBotMediaImages(
  client: QqBotOpenApiClient,
  target: { isPrivate: boolean; openId: string },
  images: ReadonlyArray<{ url?: string; fileData?: string }>,
  options?: {
    passive?: { msgId?: string; eventId?: string; nextSeq: () => number };
    onError?: (error: unknown) => void;
  },
): Promise<void> {
  if (!target.openId) return;
  for (const img of images) {
    try {
      const uploadInput = { fileType: 1 as const, url: img.url, fileData: img.fileData, srvSendMsg: false };
      const uploaded = target.isPrivate
        ? await client.uploadPrivateFile(target.openId, uploadInput)
        : await client.uploadGroupFile(target.openId, uploadInput);
      const passive = options?.passive;
      const sendInput: QqSendMessageInput = {
        msgType: 7,
        media: { file_info: uploaded.file_info },
        ...(passive?.msgId
          ? { msgId: passive.msgId, msgSeq: passive.nextSeq() }
          : passive?.eventId
            ? { eventId: passive.eventId, msgSeq: passive.nextSeq() }
            : {}),
      };
      if (target.isPrivate) await client.sendPrivateMessage(target.openId, sendInput);
      else await client.sendGroupMessage(target.openId, sendInput);
    } catch (error) {
      if (options?.onError) options.onError(error);
      else log.warn("failed to send QQ Bot media image", { event: "qq_bot_media_failed", error });
    }
  }
}
