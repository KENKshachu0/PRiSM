import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { ActionForm, Field, State, input, useResource, useStaffApi } from "./shared";

type ModelConnection = { endpoint: string; model: string; apiKey: string };

export function ModelSettings({ saved }: { saved: () => void }) {
  const { t } = useI18n();
  const request = useStaffApi();
  const current = useResource<{ model: ModelConnection | null }>("model");
  const [apiKey, setApiKey] = useState("");
  const [enabled, setEnabled] = useState(false);
  useEffect(() => { if (current.data) setEnabled(Boolean(current.data.model)); }, [current.data]);
  if (!current.data) return <State error={current.error} />;
  const connection = current.data.model;
  return (
    <section className="rounded-xl border border-ink/10 bg-panel p-5">
      <p className="mb-4 text-sm leading-relaxed text-ink/60">{t("使用支持图片输入的 OpenAI 兼容 Chat Completions 接口。API Key 仅保存在服务端，供本店功能共用。")}</p>
      <ActionForm
        key={JSON.stringify(connection)}
        label="保存大模型设置"
        done={() => { setApiKey(""); current.reload(); saved(); }}
        submit={(f) => request("model", "PUT", { model: enabled ? {
          endpoint: String(f.get("endpoint") ?? "").trim(),
          model: String(f.get("model") ?? "").trim(),
          apiKey: apiKey.trim(),
        } : null })}
      >
        <label className="flex items-center gap-3 text-sm">
          <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
          {t("配置店铺大模型")}
        </label>
        {enabled && <>
          <Field label="Chat Completions 完整地址">
            <input className={input} name="endpoint" type="url" required maxLength={2000} defaultValue={connection?.endpoint ?? ""} placeholder="https://api.example.com/v1/chat/completions" />
          </Field>
          <Field label="多模态模型名称">
            <input className={input} name="model" required maxLength={200} defaultValue={connection?.model ?? ""} />
          </Field>
          <Field label="API Key（留空保留已保存密钥）">
            <input className={input} name="apiKey" type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} required={!connection} maxLength={4000} autoComplete="new-password" />
          </Field>
        </>}
        <p className="text-xs text-ink/55">{t("移除模型连接后，仍启用智能审核的购买将无法通过，请先在在线商店关闭审核。")}</p>
      </ActionForm>
    </section>
  );
}
