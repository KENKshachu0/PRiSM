import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
  Zap,
} from "lucide-react";
import { api } from "../../api";
import { useI18n } from "../../i18n";
import { shopApi } from "../BillingPages";
import {
  Field,
  State,
  button,
  buttonQuiet,
  input,
  primary,
  segment,
  staffMessage,
  useMerchant,
  useResource,
  useStaffApi,
} from "./shared";

type ModelConnection = {
  endpoint: string;
  model: string;
  apiKey: string;
  maxTokens?: number;
  contextWindow?: number;
};
type ModelListItem = { id: string; ownedBy?: string };
type ModelTestResult = {
  ok: boolean;
  model: string;
  endpoint: string;
  latencyMs: number;
  reply?: string;
  error?: string;
};

const DEFAULT_CONTEXT_WINDOW = 262144;
const MIN_CONTEXT_WINDOW = 1024;
const MAX_CONTEXT_WINDOW = 2097152;
const CONTEXT_WINDOW_PRESETS: ReadonlyArray<{ label: string; value: number }> = [
  { label: "32K", value: 32768 },
  { label: "64K", value: 65536 },
  { label: "128K", value: 131072 },
  { label: "256K", value: 262144 },
  { label: "1M", value: 1048576 },
];

const DEFAULT_MAX_TOKENS = 32768;
const MIN_MAX_TOKENS = 256;
const MAX_MAX_TOKENS = 262144;
const MAX_TOKEN_PRESETS: ReadonlyArray<{ label: string; value: number }> = [
  { label: "8K", value: 8192 },
  { label: "16K", value: 16384 },
  { label: "32K", value: 32768 },
  { label: "64K", value: 65536 },
  { label: "128K", value: 131072 },
];

function parseBoundedInt(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

function previewCompletionsUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return null;
    let path = u.pathname.replace(/\/+$/, "");
    path = path.replace(/\/chat\/completions$/i, "").replace(/\/models$/i, "").replace(/\/+$/, "");
    const base = path ? `${u.origin}${path}` : `${u.origin}/v1`;
    return `${base}/chat/completions`;
  } catch {
    return null;
  }
}

export function ModelSettings({ saved }: { saved: () => void }) {
  const { t } = useI18n();
  const request = useStaffApi();
  const { shopCode } = useMerchant();
  const current = useResource<{ model: ModelConnection | null }>("model");

  const [endpoint, setEndpoint] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [contextWindowInput, setContextWindowInput] = useState(String(DEFAULT_CONTEXT_WINDOW));
  const [maxTokensInput, setMaxTokensInput] = useState(String(DEFAULT_MAX_TOKENS));
  const [showKey, setShowKey] = useState(false);

  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [saveNotice, setSaveNotice] = useState(false);

  const [models, setModels] = useState<ModelListItem[] | null>(null);
  const [modelFilter, setModelFilter] = useState("");
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsError, setModelsError] = useState("");

  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState("");
  const [testResult, setTestResult] = useState<ModelTestResult | null>(null);

  const connection = current.data?.model ?? null;
  const connectionKey = JSON.stringify(connection);

  useEffect(() => {
    if (!current.data) return;
    setEndpoint(current.data.model?.endpoint ?? "");
    setModel(current.data.model?.model ?? "");
    setApiKey("");
    setContextWindowInput(String(current.data.model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW));
    setMaxTokensInput(String(current.data.model?.maxTokens ?? DEFAULT_MAX_TOKENS));
    setConfirmRemove(false);
  }, [connectionKey, current.data]);

  const resolvedPreview = useMemo(() => previewCompletionsUrl(endpoint), [endpoint]);
  const filteredModels = useMemo(() => {
    if (!models) return [];
    const q = modelFilter.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (item) => item.id.toLowerCase().includes(q) || item.ownedBy?.toLowerCase().includes(q),
    );
  }, [models, modelFilter]);

  if (!current.data) return <State error={current.error} />;

  const trimmedEndpoint = endpoint.trim();
  const trimmedModel = model.trim();
  const trimmedKey = apiKey.trim();
  const parsedContextWindow = parseBoundedInt(contextWindowInput, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW);
  const parsedMaxTokens = parseBoundedInt(maxTokensInput, MIN_MAX_TOKENS, MAX_MAX_TOKENS);
  const savedContextWindow = connection?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const savedMaxTokens = connection?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const contextWindowError = contextWindowInput.trim() !== "" && parsedContextWindow === null
    ? t("上下文窗口必须为 {min} – {max} 之间的整数", { min: MIN_CONTEXT_WINDOW, max: MAX_CONTEXT_WINDOW })
    : "";
  const maxTokensExceedsContext = parsedContextWindow !== null && parsedMaxTokens !== null && parsedMaxTokens > parsedContextWindow;
  const maxTokensError = maxTokensInput.trim() !== "" && parsedMaxTokens === null
    ? t("最大输出 Token 必须为 {min} – {max} 之间的整数", { min: MIN_MAX_TOKENS, max: MAX_MAX_TOKENS })
    : maxTokensExceedsContext
      ? t("最大输出 Token 不能超过上下文窗口")
      : "";
  const tokenBudgetValid = parsedContextWindow !== null && parsedMaxTokens !== null && !maxTokensExceedsContext;
  const canUseSavedKey = Boolean(connection && resolvedPreview && (() => {
    try {
      return new URL(trimmedEndpoint).origin === new URL(connection.endpoint).origin;
    } catch {
      return false;
    }
  })());
  const hasUsableKey = Boolean(trimmedKey || canUseSavedKey);
  const dirty = connection
    ? trimmedEndpoint !== connection.endpoint
      || trimmedModel !== connection.model
      || Boolean(trimmedKey)
      || parsedContextWindow !== savedContextWindow
      || parsedMaxTokens !== savedMaxTokens
    : Boolean(
        trimmedEndpoint
        || trimmedModel
        || trimmedKey
        || contextWindowInput.trim() !== String(DEFAULT_CONTEXT_WINDOW)
        || maxTokensInput.trim() !== String(DEFAULT_MAX_TOKENS),
      );

  function markEdited() {
    setSaveError("");
    setSaveNotice(false);
    setTestError("");
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || removing) return;
    if (parsedContextWindow === null) {
      setSaveError(t("上下文窗口必须为 {min} – {max} 之间的整数", { min: MIN_CONTEXT_WINDOW, max: MAX_CONTEXT_WINDOW }));
      return;
    }
    if (parsedMaxTokens === null) {
      setSaveError(t("最大输出 Token 必须为 {min} – {max} 之间的整数", { min: MIN_MAX_TOKENS, max: MAX_MAX_TOKENS }));
      return;
    }
    if (parsedMaxTokens > parsedContextWindow) {
      setSaveError(t("最大输出 Token 不能超过上下文窗口"));
      return;
    }
    setSaveError("");
    setSaveNotice(false);
    setSaving(true);
    try {
      await request("model", "PUT", {
        model: {
          endpoint: trimmedEndpoint,
          model: trimmedModel,
          apiKey: trimmedKey,
          contextWindow: parsedContextWindow,
          maxTokens: parsedMaxTokens,
        },
      });
      setApiKey("");
      setSaveNotice(true);
      current.reload();
      saved();
    } catch (error) {
      setSaveError(error instanceof Error ? staffMessage(error) : t("操作失败"));
    } finally {
      setSaving(false);
    }
  }

  async function handleRemove() {
    if (saving || removing) return;
    setSaveError("");
    setSaveNotice(false);
    setRemoving(true);
    try {
      await request("model", "PUT", { model: null });
      setApiKey("");
      setModels(null);
      setModelFilter("");
      setTestResult(null);
      setTestError("");
      setConfirmRemove(false);
      current.reload();
      saved();
    } catch (error) {
      setSaveError(error instanceof Error ? staffMessage(error) : t("操作失败"));
    } finally {
      setRemoving(false);
    }
  }

  async function handleFetchModels() {
    if (loadingModels) return;
    setModelsError("");
    if (!trimmedEndpoint) {
      setModelsError(t("请先填写接口地址"));
      return;
    }
    if (!hasUsableKey) {
      setModelsError(t("请先填写 API Key"));
      return;
    }
    setLoadingModels(true);
    try {
      const response = await api<{ models: ModelListItem[]; endpoint: string }>(
        shopApi(shopCode, "staff/model/models"),
        {
          method: "POST",
          body: JSON.stringify({
            endpoint: trimmedEndpoint,
            ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          }),
        },
      );
      setModels(response.models);
      setModelFilter("");
    } catch (error) {
      setModelsError(error instanceof Error ? staffMessage(error) : t("获取模型列表失败"));
    } finally {
      setLoadingModels(false);
    }
  }

  async function handleQuickTest() {
    if (testing) return;
    setTestError("");
    setTestResult(null);
    if (!trimmedEndpoint) {
      setTestError(t("请先填写接口地址"));
      return;
    }
    if (!trimmedModel) {
      setTestError(t("请先填写或选择模型名称"));
      return;
    }
    if (!hasUsableKey) {
      setTestError(t("请先填写 API Key"));
      return;
    }
    if (parsedContextWindow === null) {
      setTestError(t("上下文窗口必须为 {min} – {max} 之间的整数", { min: MIN_CONTEXT_WINDOW, max: MAX_CONTEXT_WINDOW }));
      return;
    }
    if (parsedMaxTokens === null) {
      setTestError(t("最大输出 Token 必须为 {min} – {max} 之间的整数", { min: MIN_MAX_TOKENS, max: MAX_MAX_TOKENS }));
      return;
    }
    if (parsedMaxTokens > parsedContextWindow) {
      setTestError(t("最大输出 Token 不能超过上下文窗口"));
      return;
    }
    setTesting(true);
    try {
      const response = await api<{ result: ModelTestResult }>(
        shopApi(shopCode, "staff/model/test"),
        {
          method: "POST",
          body: JSON.stringify({
            endpoint: trimmedEndpoint,
            model: trimmedModel,
            contextWindow: parsedContextWindow,
            maxTokens: parsedMaxTokens,
            ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          }),
        },
      );
      setTestResult(response.result);
    } catch (error) {
      setTestError(error instanceof Error ? staffMessage(error) : t("连接测试失败"));
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="grid gap-4">
      <section className="rounded-xl border border-ink/10 bg-panel p-5">
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-ink/10 pb-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-semibold">{t("大模型连接")}</h3>
              {connection ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-mint/10 px-2.5 py-0.5 text-xs font-medium text-mint">
                  <CheckCircle2 size={13} />
                  {t("已配置")}
                </span>
              ) : (
                <span className="inline-flex items-center rounded-full bg-ink/5 px-2.5 py-0.5 text-xs font-medium text-ink/60">
                  {t("未配置")}
                </span>
              )}
            </div>
            <p className="mt-1.5 max-w-prose text-sm leading-relaxed text-ink/60">
              {t("配置店铺共用的 OpenAI 兼容接口（建议使用支持图片输入的多模态模型），供支付凭证审核等功能调用。API Key 仅保存在服务端。")}
            </p>
          </div>
          <Link
            className="focus-ring shrink-0 rounded text-sm text-mint underline underline-offset-4"
            to={`/merchant/${segment(shopCode)}/redeem`}
          >
            {t("前往支付审核")}
          </Link>
        </header>

        <form className="mt-5 grid gap-5" onSubmit={handleSave}>
          <div className="grid gap-1.5">
            <Field label="API 接口地址">
              <input
                className={input}
                name="endpoint"
                type="url"
                required
                maxLength={2000}
                value={endpoint}
                onChange={(e) => {
                  setEndpoint(e.target.value);
                  setModels(null);
                  setModelsError("");
                  setTestResult(null);
                  markEdited();
                }}
                placeholder="https://api.openai.com"
                autoComplete="off"
              />
            </Field>
            {resolvedPreview ? (
              <p className="break-all text-xs text-ink/55">
                {t("实际请求地址：")}
                <span className="font-mono text-ink/75">{resolvedPreview}</span>
              </p>
            ) : (
              <p className="text-xs text-ink/55">
                {t("填写服务商根地址或 /v1 路径即可，无需填写 /chat/completions。")}
              </p>
            )}
          </div>

          <div className="grid gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-sm font-medium" htmlFor="shop-model-api-key">
                {t("API Key")}
              </label>
              {connection && !trimmedKey && (
                <span className="text-xs text-mint">{t("已保存在服务端")}</span>
              )}
            </div>
            <div className="relative">
              <input
                id="shop-model-api-key"
                className={`${input} pr-11`}
                name="apiKey"
                type={showKey ? "text" : "password"}
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  setTestResult(null);
                  markEdited();
                }}
                required={!connection}
                maxLength={4000}
                autoComplete="new-password"
                placeholder={connection ? t("留空则保留已保存的 API Key") : "sk-..."}
              />
              <button
                type="button"
                className="focus-ring absolute right-1.5 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-md text-ink/55 hover:bg-ink/5 hover:text-ink"
                onClick={() => setShowKey((prev) => !prev)}
                aria-label={t(showKey ? "隐藏 API Key" : "显示 API Key")}
              >
                {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
            {connection && !canUseSavedKey && !trimmedKey && trimmedEndpoint && (
              <p className="text-xs text-coral">
                {t("更换接口地址后需要重新填写 API Key。")}
              </p>
            )}
          </div>

          <div className="grid gap-2">
            <label className="text-sm font-medium" htmlFor="shop-model-name">
              {t("模型名称")}
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="shop-model-name"
                className={`${input} flex-1 font-mono`}
                name="model"
                required
                maxLength={200}
                value={model}
                onChange={(e) => {
                  setModel(e.target.value);
                  setTestResult(null);
                  markEdited();
                }}
                placeholder="gpt-4o-mini / deepseek-flash"
                autoComplete="off"
              />
              <button
                type="button"
                className={`${button} shrink-0`}
                onClick={handleFetchModels}
                disabled={loadingModels || !trimmedEndpoint || !hasUsableKey}
              >
                <RefreshCw size={15} className={loadingModels ? "animate-spin" : ""} />
                {t(loadingModels ? "获取中..." : "获取模型列表")}
              </button>
            </div>

            {modelsError && (
              <p role="alert" className="flex items-start gap-1.5 text-sm text-coral">
                <AlertCircle size={15} className="mt-0.5 shrink-0" />
                <span>{modelsError}</span>
              </p>
            )}

            {models !== null && (
              <div className="mt-1 rounded-lg border border-ink/10 bg-ink/[.02] p-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-ink/65">
                    {t("已获取 {count} 个可用模型，点击即可选用", { count: models.length })}
                  </span>
                  <button
                    type="button"
                    className="text-xs text-ink/50 hover:text-ink"
                    onClick={() => setModels(null)}
                  >
                    {t("收起列表")}
                  </button>
                </div>

                {models.length > 6 && (
                  <div className="relative mb-2">
                    <Search
                      size={14}
                      className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink/45"
                    />
                    <input
                      type="search"
                      className={`${input} min-h-9 py-1.5 pl-8 text-xs`}
                      value={modelFilter}
                      onChange={(e) => setModelFilter(e.target.value)}
                      placeholder={t("筛选模型名称...")}
                      aria-label={t("筛选模型名称")}
                    />
                  </div>
                )}

                {models.length === 0 ? (
                  <p className="py-3 text-center text-xs text-ink/55">
                    {t("服务商返回了空列表，请直接手动输入模型名称。")}
                  </p>
                ) : filteredModels.length === 0 ? (
                  <p className="py-3 text-center text-xs text-ink/55">
                    {t("没有匹配的模型")}
                  </p>
                ) : (
                  <div className="grid max-h-56 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-2">
                    {filteredModels.map((item) => {
                      const selected = item.id === trimmedModel;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            setModel(item.id);
                            setTestResult(null);
                            markEdited();
                          }}
                          className={`focus-ring flex min-w-0 items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                            selected
                              ? "border-mint bg-mint/10 font-medium text-ink"
                              : "border-ink/10 bg-panel text-ink/80 hover:border-ink/25 hover:bg-ink/[.03]"
                          }`}
                        >
                          <span className="truncate font-mono">{item.id}</span>
                          {selected && <Check size={14} className="shrink-0 text-mint" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-sm font-medium" htmlFor="shop-model-context-window">
                {t("上下文窗口")}
              </label>
              <div className="flex flex-wrap items-center gap-1.5">
                {CONTEXT_WINDOW_PRESETS.map((preset) => {
                  const active = parsedContextWindow === preset.value;
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      onClick={() => {
                        setContextWindowInput(String(preset.value));
                        setTestResult(null);
                        markEdited();
                      }}
                      className={`focus-ring rounded-md border px-2 py-0.5 font-mono text-xs transition-colors ${
                        active
                          ? "border-mint bg-mint/10 font-medium text-mint"
                          : "border-ink/10 bg-panel text-ink/65 hover:border-ink/25 hover:text-ink"
                      }`}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <input
              id="shop-model-context-window"
              className={`${input} font-mono`}
              name="contextWindow"
              type="number"
              inputMode="numeric"
              required
              min={MIN_CONTEXT_WINDOW}
              max={MAX_CONTEXT_WINDOW}
              step={1}
              value={contextWindowInput}
              onChange={(e) => {
                setContextWindowInput(e.target.value);
                setTestResult(null);
                markEdited();
              }}
              placeholder={String(DEFAULT_CONTEXT_WINDOW)}
            />
            {contextWindowError ? (
              <p role="alert" className="text-xs text-coral">
                {contextWindowError}
              </p>
            ) : (
              <p className="text-xs leading-relaxed text-ink/55">
                {t("默认 {defaultValue}（256K），填写该模型支持的总上下文 Token 上限（范围 {min} – {max}）。", {
                  defaultValue: DEFAULT_CONTEXT_WINDOW,
                  min: MIN_CONTEXT_WINDOW,
                  max: MAX_CONTEXT_WINDOW,
                })}
              </p>
            )}
          </div>

          <div className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-sm font-medium" htmlFor="shop-model-max-tokens">
                {t("最大输出 Token")}
              </label>
              <div className="flex flex-wrap items-center gap-1.5">
                {MAX_TOKEN_PRESETS.map((preset) => {
                  const active = parsedMaxTokens === preset.value;
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      onClick={() => {
                        setMaxTokensInput(String(preset.value));
                        setTestResult(null);
                        markEdited();
                      }}
                      className={`focus-ring rounded-md border px-2 py-0.5 font-mono text-xs transition-colors ${
                        active
                          ? "border-mint bg-mint/10 font-medium text-mint"
                          : "border-ink/10 bg-panel text-ink/65 hover:border-ink/25 hover:text-ink"
                      }`}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <input
              id="shop-model-max-tokens"
              className={`${input} font-mono`}
              name="maxTokens"
              type="number"
              inputMode="numeric"
              required
              min={MIN_MAX_TOKENS}
              max={MAX_MAX_TOKENS}
              step={1}
              value={maxTokensInput}
              onChange={(e) => {
                setMaxTokensInput(e.target.value);
                setTestResult(null);
                markEdited();
              }}
              placeholder={String(DEFAULT_MAX_TOKENS)}
            />
            {maxTokensError ? (
              <p role="alert" className="text-xs text-coral">
                {maxTokensError}
              </p>
            ) : (
              <p className="text-xs leading-relaxed text-ink/55">
                {t("默认 {defaultValue}。思考型模型会将思考过程与正文计入同一输出上限，如遇输出被截断可适当调大（范围 {min} – {max}）。", {
                  defaultValue: DEFAULT_MAX_TOKENS,
                  min: MIN_MAX_TOKENS,
                  max: MAX_MAX_TOKENS,
                })}
              </p>
            )}
          </div>

          {saveError && (
            <p role="alert" className="text-sm text-coral">
              {saveError}
            </p>
          )}
          {saveNotice && !dirty && (
            <p role="status" className="text-sm text-mint">
              {t("大模型配置已保存")}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ink/10 pt-4">
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="submit"
                className={primary}
                disabled={saving || removing || !trimmedEndpoint || !trimmedModel || !hasUsableKey || !tokenBudgetValid}
              >
                {saving && <Loader2 size={15} className="animate-spin" />}
                {t(saving ? "保存中..." : "保存大模型设置")}
              </button>
              <button
                type="button"
                className={button}
                onClick={handleQuickTest}
                disabled={testing || saving || removing || !trimmedEndpoint || !trimmedModel || !hasUsableKey || !tokenBudgetValid}
              >
                {testing ? <Loader2 size={15} className="animate-spin" /> : <Zap size={15} />}
                {t(testing ? "测试中..." : "快速测试")}
              </button>
            </div>

            {connection && (
              <div className="flex items-center gap-2">
                {confirmRemove ? (
                  <>
                    <button
                      type="button"
                      className={`${button} border-coral/40 text-coral hover:bg-coral/10`}
                      onClick={handleRemove}
                      disabled={removing || saving}
                    >
                      {t(removing ? "移除中..." : "确认移除")}
                    </button>
                    <button
                      type="button"
                      className={buttonQuiet}
                      onClick={() => setConfirmRemove(false)}
                      disabled={removing}
                    >
                      {t("取消")}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className={`${buttonQuiet} px-2.5 py-2 text-coral hover:bg-coral/10 hover:text-coral`}
                    onClick={() => setConfirmRemove(true)}
                    disabled={saving || removing}
                  >
                    <Trash2 size={15} />
                    {t("移除配置")}
                  </button>
                )}
              </div>
            )}
          </div>

          {confirmRemove && (
            <p className="text-xs leading-relaxed text-coral">
              {t("移除模型连接后，仍启用智能审核的购买将无法通过，请先在在线商店关闭审核。")}
            </p>
          )}
        </form>

        {(testing || testError || testResult) && (
          <div className="mt-5 border-t border-ink/10 pt-4" aria-live="polite">
            {testing && (
              <div className="flex items-center gap-2.5 rounded-lg border border-ink/10 bg-ink/[.02] p-4 text-sm text-ink/65">
                <Loader2 size={16} className="animate-spin text-mint" />
                <span>{t("正在测试与 {model} 的连接...", { model: trimmedModel })}</span>
              </div>
            )}

            {testError && !testing && (
              <div
                role="alert"
                className="rounded-lg border border-coral/30 bg-coral/5 p-4 text-sm text-coral"
              >
                <div className="flex items-center gap-2 font-medium">
                  <AlertCircle size={16} />
                  <span>{t("连接测试失败")}</span>
                </div>
                <p className="mt-1.5 text-xs leading-relaxed">{testError}</p>
              </div>
            )}

            {testResult && !testing && (
              <div
                className={`rounded-lg border p-4 text-sm ${
                  testResult.ok
                    ? "border-mint/30 bg-mint/5"
                    : "border-coral/30 bg-coral/5"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    className={`flex items-center gap-2 font-medium ${
                      testResult.ok ? "text-mint" : "text-coral"
                    }`}
                  >
                    {testResult.ok ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
                    <span>{t(testResult.ok ? "连接测试成功" : "连接测试失败")}</span>
                  </div>
                  <span className="rounded-full bg-panel px-2.5 py-0.5 font-mono text-xs text-ink/65">
                    {testResult.latencyMs} ms
                  </span>
                </div>

                {testResult.ok ? (
                  <dl className="mt-3 grid gap-1.5 text-xs">
                    <div className="flex flex-wrap gap-x-2">
                      <dt className="text-ink/55">{t("响应模型：")}</dt>
                      <dd className="font-mono text-ink">{testResult.model}</dd>
                    </div>
                    {testResult.reply && (
                      <div className="flex flex-wrap gap-x-2">
                        <dt className="text-ink/55">{t("测试回复：")}</dt>
                        <dd className="break-all font-mono text-ink">{testResult.reply}</dd>
                      </div>
                    )}
                    <div className="flex flex-wrap gap-x-2">
                      <dt className="text-ink/55">{t("请求地址：")}</dt>
                      <dd className="break-all font-mono text-ink/60">{testResult.endpoint}</dd>
                    </div>
                  </dl>
                ) : (
                  <div className="mt-2 grid gap-1.5 text-xs">
                    <p className="break-all text-coral">{testResult.error}</p>
                    <p className="break-all font-mono text-ink/55">
                      {t("请求地址：")}
                      {testResult.endpoint}
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
