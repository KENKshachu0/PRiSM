import { html, raw } from "hono/html";
import type { StaffPrincipal } from "../bindings.js";
import type { AccessibleMcpShop } from "../mcp-authorizations.js";
import type { Locale } from "../notices.js";
import {
  MCP_PERMISSION_DEFINITIONS,
  type McpPermissionDefinition,
  type McpPermissionRisk,
} from "../mcp-permissions.js";

export type McpConsentPageProps = {
  locale: Locale;
  nonce: string;
  requestId: string;
  clientName: string;
  endpointUrl: string;
  shops: readonly AccessibleMcpShop[];
  userDisplayName: string;
  userHandle: string;
  requestedScope: string;
  redirectUri: string;
  offlineAccessRequested: boolean;
  writeRequested: boolean;
};

export type McpOAuthErrorPageProps = {
  locale: Locale;
  nonce: string;
  errorCode: string;
  title: string;
  message: string;
  detail?: string;
  showLogin?: boolean;
  loginUrl?: string;
  showSettings?: boolean;
};

const ROLE_LABELS: Record<
  StaffPrincipal["staffRole"],
  { zh: string; en: string }
> = {
  owner: { zh: "店主", en: "Owner" },
  manager: { zh: "店员管理", en: "Manager" },
  viewer: { zh: "只读成员", en: "Read-only" },
  none: { zh: "无权限", en: "No Access" },
};

const RISK_LABELS: Record<McpPermissionRisk, { zh: string; en: string }> = {
  low: { zh: "只读", en: "Read" },
  medium: { zh: "自管理", en: "Self-manage" },
  high: { zh: "写入", en: "Write" },
  critical: { zh: "高风险 · 实体设备", en: "Critical · Hardware" },
};

const SHARED_STYLES = `
  :root {
    --canvas: #f5f5f7;
    --panel: #ffffff;
    --surface: #f5f5f7;
    --ink: 29 29 31;
    --mint: #0066d6;
    --primary: #0066d6;
    --coral: #d94f45;
    --warning: #b86e00;
    --success: #1b8a4b;
    --shadow: 0 12px 36px rgba(29, 29, 31, 0.06);
    color-scheme: light;
    font-family: -apple-system, BlinkMacSystemFont, ui-sans-serif, system-ui, "Segoe UI", sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --canvas: #111113;
      --panel: #1c1c1e;
      --surface: #2c2c2e;
      --ink: 245 245 247;
      --mint: #409cff;
      --primary: #0b6fd8;
      --coral: #e06056;
      --warning: #ffb340;
      --success: #34c774;
      --shadow: 0 14px 40px rgba(0, 0, 0, 0.28);
      color-scheme: dark;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100dvh;
    background: var(--canvas);
    color: rgb(var(--ink));
    padding: max(20px, env(safe-area-inset-top)) 16px max(28px, env(safe-area-inset-bottom));
    display: flex;
    align-items: center;
    justify-content: center;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  .shell {
    width: 100%;
    max-width: 560px;
  }
  .card {
    background: var(--panel);
    border-radius: 28px;
    padding: 28px 24px;
    box-shadow: var(--shadow);
    border: 1px solid rgb(var(--ink) / 0.06);
  }
  @media (min-width: 560px) {
    .card { padding: 32px; }
  }
  .brand-row {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 12px;
    margin-bottom: 18px;
  }
  .badge-prism {
    width: 44px;
    height: 44px;
    border-radius: 14px;
    background: var(--primary);
    color: #fff;
    display: grid;
    place-items: center;
    font-weight: 700;
    font-size: 16px;
    letter-spacing: -0.02em;
  }
  .badge-client {
    width: 44px;
    height: 44px;
    border-radius: 14px;
    background: var(--surface);
    border: 1px solid rgb(var(--ink) / 0.1);
    color: rgb(var(--ink));
    display: grid;
    place-items: center;
    font-weight: 700;
    font-size: 17px;
  }
  .link-arrow {
    color: rgb(var(--ink) / 0.4);
    font-size: 16px;
    font-weight: 600;
  }
  h1 {
    margin: 0;
    text-align: center;
    font-size: clamp(22px, 4vw, 26px);
    line-height: 1.25;
    letter-spacing: -0.02em;
    overflow-wrap: anywhere;
  }
  .subtitle {
    margin: 8px 0 0;
    text-align: center;
    font-size: 14.5px;
    color: rgb(var(--ink) / 0.68);
  }
  .context-grid {
    margin-top: 20px;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
    gap: 10px;
  }
  .context-pill {
    background: var(--surface);
    border: 1px solid rgb(var(--ink) / 0.06);
    border-radius: 16px;
    padding: 12px 14px;
    min-width: 0;
  }
  .context-label {
    font-size: 11.5px;
    font-weight: 600;
    color: rgb(var(--ink) / 0.55);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .context-value {
    margin-top: 3px;
    font-size: 14.5px;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .context-sub {
    margin-top: 2px;
    font-size: 12px;
    color: rgb(var(--ink) / 0.58);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    overflow-wrap: anywhere;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
  }
  .pill-neutral { background: rgb(var(--ink) / 0.08); color: rgb(var(--ink) / 0.78); }
  .pill-info { background: color-mix(in srgb, var(--mint) 14%, transparent); color: var(--mint); }
  .pill-warn { background: color-mix(in srgb, var(--warning) 14%, transparent); color: var(--warning); }
  .pill-danger { background: color-mix(in srgb, var(--coral) 14%, transparent); color: var(--coral); }
  .banner {
    margin-top: 16px;
    padding: 12px 14px;
    border-radius: 16px;
    font-size: 13.5px;
    line-height: 1.45;
  }
  .banner-warn {
    background: color-mix(in srgb, var(--warning) 10%, var(--panel));
    border: 1px solid color-mix(in srgb, var(--warning) 28%, transparent);
    color: rgb(var(--ink) / 0.9);
  }
  .banner-info {
    background: color-mix(in srgb, var(--mint) 9%, var(--panel));
    border: 1px solid color-mix(in srgb, var(--mint) 24%, transparent);
    color: rgb(var(--ink) / 0.9);
  }
  .banner-error {
    background: color-mix(in srgb, var(--coral) 10%, var(--panel));
    border: 1px solid color-mix(in srgb, var(--coral) 28%, transparent);
    color: var(--coral);
    font-weight: 600;
  }
  .section-head {
    margin-top: 22px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .section-title {
    margin: 0;
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 0.01em;
    color: rgb(var(--ink) / 0.65);
  }
  .preset-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .preset-btn {
    border: 1px solid rgb(var(--ink) / 0.14);
    background: transparent;
    color: rgb(var(--ink) / 0.85);
    border-radius: 999px;
    padding: 4px 10px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
  }
  .preset-btn:hover { background: rgb(var(--ink) / 0.05); }
  .perm-list {
    margin-top: 10px;
    display: grid;
    gap: 8px;
  }
  .perm-item {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 12px 14px;
    border-radius: 16px;
    background: var(--surface);
    border: 1px solid rgb(var(--ink) / 0.07);
    cursor: pointer;
    transition: border-color 120ms ease, background-color 120ms ease;
  }
  .perm-item:hover:not(.is-disabled) {
    border-color: color-mix(in srgb, var(--mint) 40%, transparent);
  }
  .perm-item.is-critical {
    border-color: color-mix(in srgb, var(--coral) 28%, transparent);
    background: color-mix(in srgb, var(--coral) 5%, var(--surface));
  }
  .perm-item.is-disabled {
    opacity: 0.52;
    cursor: not-allowed;
  }
  .perm-item input[type="checkbox"] {
    margin: 3px 0 0;
    width: 18px;
    height: 18px;
    flex: none;
    accent-color: var(--primary);
    cursor: inherit;
  }
  .perm-body { flex: 1; min-width: 0; }
  .perm-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .perm-title {
    font-size: 14px;
    font-weight: 600;
  }
  .perm-tags {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .perm-desc {
    margin: 3px 0 0;
    font-size: 12.5px;
    color: rgb(var(--ink) / 0.66);
    line-height: 1.4;
  }
  .session-box {
    margin-top: 18px;
    padding: 13px 14px;
    border-radius: 16px;
    background: var(--surface);
    border: 1px solid rgb(var(--ink) / 0.06);
  }
  .session-toggle {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    cursor: pointer;
  }
  .session-toggle input[type="checkbox"] {
    margin: 3px 0 0;
    width: 18px;
    height: 18px;
    flex: none;
    accent-color: var(--primary);
  }
  .meta-box {
    margin-top: 16px;
    padding: 12px 14px;
    border-radius: 16px;
    border: 1px dashed rgb(var(--ink) / 0.14);
    font-size: 12.5px;
    color: rgb(var(--ink) / 0.66);
    display: grid;
    gap: 6px;
  }
  .meta-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    color: rgb(var(--ink) / 0.85);
    overflow-wrap: anywhere;
  }
  .actions {
    margin-top: 22px;
    display: grid;
    gap: 10px;
  }
  @media (min-width: 440px) {
    .actions-row {
      grid-template-columns: 1fr 1fr;
    }
    .actions-row .btn-primary { order: 2; }
    .actions-row .btn-secondary { order: 1; }
  }
  .btn {
    min-height: 48px;
    border-radius: 16px;
    border: 0;
    padding: 12px 18px;
    font-family: inherit;
    font-size: 15px;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    transition: opacity 120ms ease, transform 100ms ease;
  }
  .btn:active:not(:disabled) { transform: scale(0.985); }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-primary {
    background: var(--primary);
    color: #fff;
  }
  .btn-secondary {
    background: rgb(var(--ink) / 0.08);
    color: rgb(var(--ink));
  }
  .btn-focus:focus-visible, input:focus-visible, a:focus-visible, button:focus-visible {
    outline: 2px solid var(--mint);
    outline-offset: 2px;
  }
  .foot-links {
    margin-top: 14px;
    text-align: center;
    font-size: 12.5px;
    color: rgb(var(--ink) / 0.56);
  }
  .foot-links a {
    color: var(--mint);
    text-decoration: none;
    font-weight: 600;
  }
  .foot-links a:hover { text-decoration: underline; }
  .hidden { display: none; }
`;

function pick(text: { zh: string; en: string }, locale: Locale): string {
  return text[locale];
}

function redirectBadge(redirectUri: string, locale: Locale): string {
  try {
    const url = new URL(redirectUri);
    if (url.protocol === "https:") {
      return locale === "zh" ? "HTTPS 安全回调" : "HTTPS callback";
    }
    return locale === "zh" ? "本地回环回调" : "Loopback callback";
  } catch {
    return locale === "zh" ? "回调地址" : "Callback";
  }
}

function redirectOriginLabel(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    return url.origin;
  } catch {
    return redirectUri;
  }
}

function renderShopItem(shop: AccessibleMcpShop, locale: Locale) {
  const roleLabel = pick(ROLE_LABELS[shop.staffRole], locale);
  const roleClass = shop.canWrite ? "pill-info" : "pill-neutral";
  return html`
    <label class="perm-item">
      <input
        type="checkbox"
        name="shop"
        value="${shop.id}"
        data-can-write="${shop.canWrite ? "1" : "0"}"
        checked
      />
      <div class="perm-body">
        <div class="perm-top">
          <span class="perm-title">${shop.name}</span>
          <span class="perm-tags">
            <span class="pill ${roleClass}">${roleLabel}</span>
          </span>
        </div>
        <div class="context-sub">${shop.publicId} · ${shop.timeZone}</div>
      </div>
    </label>
  `;
}

function renderPermissionItem(
  def: McpPermissionDefinition,
  locale: Locale,
  options: { checked: boolean; disabled: boolean },
) {
  const riskClass =
    def.risk === "critical"
      ? "pill-danger"
      : def.risk === "high"
        ? "pill-warn"
        : def.risk === "medium"
          ? "pill-info"
          : "pill-neutral";
  const toolLabel =
    locale === "zh" ? `${def.tools.length} 个工具` : `${def.tools.length} tools`;
  return html`
    <label
      class="perm-item${def.risk === "critical" ? " is-critical" : ""}${options.disabled ? " is-disabled" : ""}"
    >
      <input
        type="checkbox"
        name="perm"
        value="${def.id}"
        data-group="${def.group}"${options.checked ? raw(" checked") : ""}${options.disabled ? raw(" disabled") : ""}
      />
      <div class="perm-body">
        <div class="perm-top">
          <span class="perm-title">${pick(def.title, locale)}</span>
          <span class="perm-tags">
            <span class="pill ${riskClass}">${pick(RISK_LABELS[def.risk], locale)}</span>
            <span class="pill pill-neutral">${toolLabel}</span>
          </span>
        </div>
        <p class="perm-desc">${pick(def.description, locale)}</p>
      </div>
    </label>
  `;
}

export function renderMcpConsentPage(props: McpConsentPageProps) {
  const { locale, nonce } = props;
  const zh = locale === "zh";
  const clientInitial =
    props.clientName.trim().charAt(0).toUpperCase() || "M";
  const readDefs = MCP_PERMISSION_DEFINITIONS.filter((d) => d.group === "read");
  const writeDefs = MCP_PERMISSION_DEFINITIONS.filter(
    (d) => d.group === "write",
  );
  const canWriteAny = props.shops.some((item) => item.canWrite);
  const hasMixedWrite =
    canWriteAny && props.shops.some((item) => !item.canWrite);
  const selectableCount =
    readDefs.length + (props.writeRequested && canWriteAny ? writeDefs.length : 0);

  return html`<!doctype html>
<html lang="${zh ? "zh-CN" : "en"}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${zh ? `授权 ${props.clientName} · PRiSM` : `Authorize ${props.clientName} · PRiSM`}</title>
    <style nonce="${nonce}">${raw(SHARED_STYLES)}</style>
  </head>
  <body>
    <main class="shell">
      <div class="card">
        <div class="brand-row" aria-hidden="true">
          <div class="badge-prism">P</div>
          <span class="link-arrow">⇄</span>
          <div class="badge-client">${clientInitial}</div>
        </div>

        <h1>
          ${zh
            ? `授权「${props.clientName}」访问店铺`
            : `Authorize “${props.clientName}”`}
        </h1>
        <p class="subtitle">
          ${zh
            ? "选择允许访问的店铺与操作范围。授权后可随时在账号设置中增减店铺、调整权限或撤销会话。"
            : "Choose which shops and permissions this MCP client may access. You can update shops, permissions, or revoke access anytime in Account Settings."}
        </p>

        <div class="context-grid">
          <div class="context-pill">
            <div class="context-label">
              <span>${zh ? "统一接入端点" : "MCP Endpoint"}</span>
              <span class="pill pill-info">
                ${zh
                  ? `${props.shops.length} 家可选店铺`
                  : `${props.shops.length} ${props.shops.length === 1 ? "shop" : "shops"}`}
              </span>
            </div>
            <div class="context-value">/mcp</div>
            <div class="context-sub">${props.endpointUrl}</div>
          </div>
          <div class="context-pill">
            <div class="context-label">
              <span>${zh ? "当前账号" : "Signed-in account"}</span>
              <span class="pill pill-neutral">MCP OAuth</span>
            </div>
            <div class="context-value">${props.userDisplayName || (zh ? "PRiSM 用户" : "PRiSM User")}</div>
            ${props.userHandle ? html`<div class="context-sub">@${props.userHandle}</div>` : ""}
          </div>
        </div>

        ${props.writeRequested
          ? html`
              <div
                id="write-warn-banner"
                class="banner banner-warn${canWriteAny ? "" : " hidden"}"
                role="note"
              >
                ${zh
                  ? "此应用请求了店铺写入与操作权限（包含余额、场次或设备控制）。请按需勾选授权店铺与权限；对只读成员店铺的写操作会在运行时自动拦截。"
                  : "This client requests write & control permissions (including balances, sessions, or devices). Uncheck any shop or capability you do not want to grant; read-only shops remain write-protected at runtime."}
              </div>
              <div
                id="write-readonly-banner"
                class="banner banner-info${!canWriteAny ? "" : " hidden"}"
                role="note"
              >
                ${zh
                  ? "该应用请求了写入权限，但当前所选店铺均为只读成员身份。写入权限已锁定禁用，继续授权将仅授予只读权限。"
                  : "This client requested write permissions, but all currently selected shops are read-only for your account. Write permissions are disabled."}
              </div>
            `
          : ""}

        <form id="consent-form" method="post" action="/oauth/mcp/consent">
          <input type="hidden" name="request" value="${props.requestId}" />
          <input type="hidden" name="shops_submitted" value="1" />
          <input type="hidden" name="permissions_submitted" value="1" />

          <div class="section-head">
            <h2 class="section-title">
              ${zh ? "授权店铺" : "Authorized shops"}
            </h2>
            <div class="preset-row">
              <span id="shop-count" class="pill pill-neutral">
                ${zh
                  ? `已选 ${props.shops.length} / ${props.shops.length} 家`
                  : `${props.shops.length} / ${props.shops.length} selected`}
              </span>
              ${props.shops.length > 1
                ? html`
                    <button type="button" class="preset-btn" data-shop-preset="all">
                      ${zh ? "全选" : "Select all"}
                    </button>
                    ${hasMixedWrite
                      ? html`
                          <button type="button" class="preset-btn" data-shop-preset="writable">
                            ${zh ? "仅可写店铺" : "Writable only"}
                          </button>
                        `
                      : ""}
                  `
                : ""}
            </div>
          </div>

          <div class="perm-list">
            ${props.shops.map((shop) => renderShopItem(shop, locale))}
          </div>

          <div class="section-head">
            <h2 class="section-title">
              ${zh ? "读取权限" : "Read permissions"}
            </h2>
            <div class="preset-row">
              <span id="perm-count" class="pill pill-neutral">
                ${zh
                  ? `已选 ${selectableCount} / ${selectableCount} 项`
                  : `${selectableCount} / ${selectableCount} selected`}
              </span>
              ${props.writeRequested && canWriteAny
                ? html`
                    <button type="button" class="preset-btn" data-preset="all">
                      ${zh ? "全部允许" : "Select all"}
                    </button>
                    <button type="button" class="preset-btn" data-preset="readonly">
                      ${zh ? "仅只读" : "Read-only"}
                    </button>
                  `
                : props.writeRequested
                  ? html`
                      <button type="button" class="preset-btn hidden" data-preset="all">
                        ${zh ? "全部允许" : "Select all"}
                      </button>
                      <button type="button" class="preset-btn hidden" data-preset="readonly">
                        ${zh ? "仅只读" : "Read-only"}
                      </button>
                    `
                  : ""}
            </div>
          </div>

          <div class="perm-list">
            ${readDefs.map((def) =>
              renderPermissionItem(def, locale, { checked: true, disabled: false }),
            )}
          </div>

          ${props.writeRequested
            ? html`
                <div class="section-head">
                  <h2 class="section-title">
                    ${zh ? "写入与操作权限" : "Write & control permissions"}
                  </h2>
                </div>
                <div class="perm-list">
                  ${writeDefs.map((def) =>
                    renderPermissionItem(def, locale, {
                      checked: canWriteAny,
                      disabled: !canWriteAny,
                    }),
                  )}
                </div>
              `
            : ""}

          <div class="section-head">
            <h2 class="section-title">${zh ? "会话与续期" : "Session & renewal"}</h2>
          </div>
          <div class="session-box">
            ${props.offlineAccessRequested
              ? html`
                  <label class="session-toggle">
                    <input
                      type="checkbox"
                      name="offline_access"
                      value="1"
                      checked
                    />
                    <div class="perm-body">
                      <div class="perm-top">
                        <span class="perm-title">
                          ${zh ? "允许后台自动续期（最长 30 天）" : "Allow background renewal (up to 30 days)"}
                        </span>
                        <span class="pill pill-info">offline_access</span>
                      </div>
                      <p class="perm-desc">
                        ${zh
                          ? "签发可轮换的刷新令牌，避免每小时重新登录。若取消勾选，本次授权仅在 1 小时内有效。"
                          : "Issues a rotating refresh token so you do not have to sign in every hour. Uncheck to limit this session to 1 hour."}
                      </p>
                    </div>
                  </label>
                `
              : html`
                  <div class="perm-top">
                    <span class="perm-title">${zh ? "单次临时会话（1 小时）" : "Single 1-hour session"}</span>
                    <span class="pill pill-neutral">${zh ? "无后台续期" : "No refresh token"}</span>
                  </div>
                  <p class="perm-desc">
                    ${zh
                      ? "此应用未请求 offline_access，访问令牌将在 1 小时后过期，不会在后台自动续期。"
                      : "This client did not request offline_access. Access expires after 1 hour without background renewal."}
                  </p>
                `}
          </div>

          <div class="meta-box">
            <div class="meta-row">
              <span>${zh ? "授权后将跳转至" : "Redirects after approval"}</span>
              <span class="pill pill-neutral">${redirectBadge(props.redirectUri, locale)}</span>
            </div>
            <div class="mono">${redirectOriginLabel(props.redirectUri)}</div>
            ${props.redirectUri !== redirectOriginLabel(props.redirectUri)
              ? html`<div class="mono">${props.redirectUri}</div>`
              : ""}
            <div>
              ${zh
                ? "本次授权确认页 5 分钟内有效；拒绝不会向应用泄露任何店铺数据。"
                : "This consent request expires in 5 minutes. Denying shares no shop data."}
            </div>
          </div>

          <div id="shop-empty-hint" class="banner banner-error hidden" role="alert">
            ${zh
              ? "请至少选择一个店铺后再允许授权，或点击「拒绝」取消本次连接。"
              : "Select at least one shop to continue, or choose Deny to cancel."}
          </div>

          <div id="perm-empty-hint" class="banner banner-error hidden" role="alert">
            ${zh
              ? "请至少保留一项权限后再允许授权，或点击「拒绝」取消本次连接。"
              : "Select at least one permission to continue, or choose Deny to cancel."}
          </div>

          <div class="actions actions-row">
            <button
              id="allow-btn"
              class="btn btn-primary"
              type="submit"
              name="decision"
              value="allow"
            >
              ${zh ? "允许授权" : "Authorize"}
            </button>
            <button
              id="deny-btn"
              class="btn btn-secondary"
              type="submit"
              name="decision"
              value="deny"
            >
              ${zh ? "拒绝" : "Deny"}
            </button>
          </div>
        </form>

        <div class="foot-links">
          <a href="/settings" target="_blank" rel="noopener">
            ${zh ? "在账号设置中管理全部 OAuth 授权会话 →" : "Manage all OAuth sessions in Account Settings →"}
          </a>
        </div>
      </div>
    </main>
    <script nonce="${nonce}">
      (() => {
        const form = document.getElementById("consent-form");
        if (!form) return;
        const shopBoxes = Array.from(form.querySelectorAll('input[name="shop"]'));
        const permBoxes = Array.from(form.querySelectorAll('input[name="perm"]'));
        const writeBoxes = permBoxes.filter((box) => box.getAttribute("data-group") === "write");
        const shopCountEl = document.getElementById("shop-count");
        const countEl = document.getElementById("perm-count");
        const allowBtn = document.getElementById("allow-btn");
        const shopEmptyHint = document.getElementById("shop-empty-hint");
        const emptyHint = document.getElementById("perm-empty-hint");
        const writeWarnBanner = document.getElementById("write-warn-banner");
        const writeReadonlyBanner = document.getElementById("write-readonly-banner");
        const permPresetBtns = Array.from(form.querySelectorAll("[data-preset]"));
        const isZh = document.documentElement.lang.startsWith("zh");

        const sync = () => {
          const selectedShops = shopBoxes.filter((box) => box.checked);
          const selectedCanWrite = selectedShops.some((box) => box.getAttribute("data-can-write") === "1");

          writeBoxes.forEach((box) => {
            const label = box.closest(".perm-item");
            if (!selectedCanWrite) {
              if (!box.disabled) {
                box.dataset.lastChecked = box.checked ? "1" : "0";
              }
              box.checked = false;
              box.disabled = true;
              if (label) label.classList.add("is-disabled");
            } else {
              if (box.disabled && box.dataset.lastChecked === "1") {
                box.checked = true;
              }
              box.disabled = false;
              if (label) label.classList.remove("is-disabled");
            }
          });

          if (writeWarnBanner) writeWarnBanner.classList.toggle("hidden", !selectedCanWrite);
          if (writeReadonlyBanner) writeReadonlyBanner.classList.toggle("hidden", selectedCanWrite);
          permPresetBtns.forEach((btn) => btn.classList.toggle("hidden", !selectedCanWrite));

          const enabledBoxes = permBoxes.filter((box) => !box.disabled);
          const selectedPerms = enabledBoxes.filter((box) => box.checked).length;

          if (shopCountEl) {
            shopCountEl.textContent = isZh
              ? "已选 " + selectedShops.length + " / " + shopBoxes.length + " 家"
              : selectedShops.length + " / " + shopBoxes.length + " selected";
          }
          if (countEl) {
            countEl.textContent = isZh
              ? "已选 " + selectedPerms + " / " + enabledBoxes.length + " 项"
              : selectedPerms + " / " + enabledBoxes.length + " selected";
          }
          if (shopEmptyHint) shopEmptyHint.classList.toggle("hidden", selectedShops.length > 0);
          if (emptyHint) emptyHint.classList.toggle("hidden", selectedPerms > 0);
          if (allowBtn) allowBtn.disabled = selectedShops.length === 0 || selectedPerms === 0;
        };

        shopBoxes.forEach((box) => box.addEventListener("change", sync));
        permBoxes.forEach((box) => box.addEventListener("change", sync));

        form.querySelectorAll("[data-shop-preset]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const preset = btn.getAttribute("data-shop-preset");
            shopBoxes.forEach((box) => {
              box.checked = preset === "all" || box.getAttribute("data-can-write") === "1";
            });
            sync();
          });
        });

        permPresetBtns.forEach((btn) => {
          btn.addEventListener("click", () => {
            const preset = btn.getAttribute("data-preset");
            permBoxes.forEach((box) => {
              if (box.disabled) return;
              box.checked = preset === "all" || box.getAttribute("data-group") === "read";
            });
            sync();
          });
        });

        sync();
      })();
    </script>
  </body>
</html>`;
}

export function renderMcpOAuthErrorPage(props: McpOAuthErrorPageProps) {
  const { locale, nonce } = props;
  const zh = locale === "zh";
  return html`<!doctype html>
<html lang="${zh ? "zh-CN" : "en"}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${props.title} · PRiSM</title>
    <style nonce="${nonce}">${raw(SHARED_STYLES)}</style>
  </head>
  <body>
    <main class="shell">
      <div class="card">
        <div class="brand-row" aria-hidden="true">
          <div class="badge-prism">P</div>
        </div>
        <h1>${props.title}</h1>
        <p class="subtitle">${props.message}</p>
        <div class="meta-box">
          <div class="meta-row">
            <span>${zh ? "错误代码" : "Error code"}</span>
            <span class="pill pill-danger">${props.errorCode}</span>
          </div>
          ${props.detail ? html`<div class="mono">${props.detail}</div>` : ""}
        </div>
        <div class="actions">
          ${props.showLogin && props.loginUrl
            ? html`<a class="btn btn-primary" href="${props.loginUrl}">${zh ? "前往登录" : "Sign in"}</a>`
            : ""}
          ${props.showSettings !== false
            ? html`<a class="btn btn-secondary" href="/settings">${zh ? "前往账号设置" : "Account Settings"}</a>`
            : ""}
        </div>
      </div>
    </main>
  </body>
</html>`;
}
