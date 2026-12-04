import { X } from "lucide-react";
import { Link } from "react-router-dom";
import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { pictureDataUrl, UPLOAD_TYPES } from "../page-blocks/picture";
import { parseYuanToCents, formatCents } from "./gift-store-price";
import { ActionForm, Field, State, input, useResource, useStaffApi, useMerchant, segment, buttonQuiet } from "./shared";

type Recipients = { keywords: string[] };
type TestResult = { passed: boolean; reasons: string[]; extracted: Record<string, unknown> | null; checkedAt: string; timeZone: string };
const cleanKeywords = (values: string[]) => [...new Set(values.map(value => value.trim()).filter(Boolean))];

export function ReceiptProofSettings() {
  const { t } = useI18n();
  const request = useStaffApi();
  const { shopCode } = useMerchant();
  const [enabled, setEnabled] = useState(false);
  const current = useResource<{ recipients: Recipients; enabled: boolean; modelConfigured: boolean }>("model/receipt-settings");
  const [keywords, setKeywords] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [proof, setProof] = useState("");
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState("");
  const [result, setResult] = useState<TestResult | null>(null);
  useEffect(() => {
    if (!current.data) return;
    setEnabled(current.data.enabled);
    setKeywords(current.data.recipients.keywords);
  }, [current.data]);
  if (!current.data) return <State error={current.error} />;
  const modelConfigured = current.data.modelConfigured;
  const dirty = enabled !== current.data.enabled || JSON.stringify({ keywords: cleanKeywords(keywords) }) !== JSON.stringify(current.data.recipients);
  async function take(file?: File) {
    setResult(null);
    setProof("");
    setProblem("");
    if (!file) return;
    setReading(true);
    try {
      // The same limit as a player's upload, so the test sees the picture a purchase would.
      const picture = await pictureDataUrl(file, 2 * 1024 * 1024);
      if (picture.ok) setProof(picture.url);
      else setProblem(t(picture.reason === "unsupported" ? "仅支持 PNG、JPEG 或 WebP 格式图片" : picture.reason === "tooLarge" ? "图片过大，无法压缩上传，请换一张截图" : "读取图片失败，请重新选择"));
    } finally { setReading(false); }
  }
  const fields = [
    ["platform", "支付平台"], ["amountCents", "识别金额"], ["recipient", "收款方名称 / ID"],
    ["recipientMatch", "收款方核对"],
    ["orderNumber", "支付订单号"], ["paymentTime", "支付日期和时间"], ["tampering", "篡改检查"],
    ["orderNumberTime", "订单号时间核对"], ["synthid", "SynthID 水印"],
  ] as const;
  return <div className="grid w-full gap-4">
    <section className="min-w-0 rounded-xl border border-ink/10 bg-panel p-5">
    <header className="flex flex-wrap items-start justify-between gap-4 border-b border-ink/10 pb-4">
      <div><h3 className="mb-1 font-semibold">{t("支付审核设置")}</h3><p className="max-w-prose text-sm leading-relaxed text-ink/55">{t("支付凭证通过审核后自动发放商品，未通过时引导玩家重新上传或联系店员。")}</p></div>
      <Link className="focus-ring shrink-0 rounded text-sm text-mint underline underline-offset-4" to={`/merchant/${segment(shopCode)}/settings?group=model`}>{t(modelConfigured ? "管理模型连接" : "配置模型连接")}</Link>
    </header>
    <div className="py-5">
      <ActionForm label="保存审核设置" done={() => { setSaved(true); setResult(null); current.reload(); }} submit={() => request("model/receipt-settings", "PUT", { ...(modelConfigured || enabled ? { enabled } : {}), keywords: cleanKeywords(keywords) })}>
        <label className="flex cursor-pointer items-start justify-between gap-4 text-sm"><span><span className="block font-medium">{t("启用模型审核")}</span><span className="mt-1 block text-xs leading-relaxed text-ink/55">{t("检查金额、支付时间、订单号与时间是否匹配、收款方、订单重复及可见篡改迹象；模型带有 SynthID 检测工具时一并检测 AI 生成水印。")}</span></span><input type="checkbox" role="switch" className="admin-switch mt-0.5" checked={enabled} disabled={!modelConfigured && !enabled} onChange={e => { setEnabled(e.target.checked); setSaved(false); }} /></label>
        {!modelConfigured && <p className="text-sm text-coral">{t("请先保存大模型连接")}</p>}
        <div className="mt-1 border-t border-ink/10 pt-4">
          <h4 className="text-sm font-medium">{t("收款方关键词")}</h4>
          <p className="mt-1 max-w-prose text-xs leading-relaxed text-ink/55">{t("用于核对支付凭证中的收款方，请填写店铺的收款名称、昵称或账号 ID。")}</p>
        </div>
        <div className="grid gap-2">
          {(keywords.length < 40 ? [...keywords, ""] : keywords).map((keyword, index) => {
            const draft = index === keywords.length;
            return <div key={index} className="flex items-center gap-2">
              <input className={input} value={keyword} aria-label={`${t("收款方关键词")} ${index + 1}`} maxLength={100} autoComplete="off" placeholder={draft ? t("添加收款名称或 ID") : undefined}
                onChange={e => {
                  const next = e.target.value;
                  setKeywords(values => index < values.length ? values.map((value, i) => i === index ? next : value) : next ? [...values, next] : values);
                  setSaved(false);
                }}
                onBlur={() => { if (!draft && !keywords[index]?.trim()) setKeywords(values => values.filter((_, i) => i !== index)); }} />
              {!draft && <button type="button" className={`${buttonQuiet} size-11 shrink-0 justify-center`} aria-label={`${t("移除关键词")} ${index + 1}`} onClick={() => { setKeywords(values => values.filter((_, i) => i !== index)); setSaved(false); }}><X size={16} /></button>}
            </div>;
          })}
        </div>
        {saved && <p role="status" className="text-sm text-mint">{t("已保存")}</p>}
      </ActionForm>
    </div>
    </section>
    <section className="min-w-0 rounded-xl border border-ink/10 bg-panel p-5" id="receipt-test">
      <h3 className="font-semibold">{t("凭证识别测试")}</h3>
      <p className="mt-1 mb-5 text-xs text-ink/55">{t("仅识别和校验，不发放商品")}</p>
      <div>
      <p className="mb-4 max-w-prose text-xs leading-relaxed text-ink/55">{t("使用已保存的规则，上传截图查看识别结果和未通过原因。")}</p>
      {dirty && <p className="mb-4 text-sm text-coral">{t("审核设置有未保存更改，请先保存后再测试")}</p>}
      <ActionForm label="开始识别测试" submitDisabled={!modelConfigured || dirty || !proof || reading} done={() => {}} submit={async f => {
        const amount = parseYuanToCents(String(f.get("amount") ?? ""));
        if (amount === null) throw new Error(t("请输入有效的目标金额"));
        setResult(null);
        const answer = await request<{ result: TestResult }>("model/test-receipt", "POST", { proof, expectedAmountCents: amount });
        setResult(answer.result);
      }}>
        <Field label="目标金额" unit="元"><input name="amount" className={input} type="number" required min="0.01" max="1000000" step="0.01" placeholder="50.00" onChange={() => setResult(null)} /></Field>
        <p className="text-xs text-ink/55">{t("支付时间按店铺所在时区判断，与玩家购买时一致。")}</p>
        <Field label="测试凭证截图"><label className="focus-ring inline-flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-ink/20 bg-ink/[.02] px-4 py-6 text-sm text-ink/65 focus-within:ring-2 focus-within:ring-mint"><span>{t(proof ? "更换截图" : "选择凭证截图")}</span><input className="sr-only" type="file" accept={UPLOAD_TYPES.join(",")} disabled={reading} onChange={e => void take(e.target.files?.[0])} /></label></Field>
        {reading && <p role="status" className="text-sm text-ink/60">{t("正在读取图片…")}</p>}
        {problem && <p role="alert" className="text-sm text-coral">{problem}</p>}
        {proof && <img src={proof} alt={t("测试凭证预览")} className="max-h-64 max-w-full rounded-lg object-contain" />}
      </ActionForm>
      </div>
      {result ? <div className="mt-5 min-w-0 border-t border-ink/10 pt-5" aria-live="polite">
        <p className={`font-semibold ${result.passed ? "text-mint" : "text-coral"}`}>{t(result.passed ? "审核通过（仅测试）" : "审核未通过")}</p>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink/65">{result.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
        <dl className="mt-4 divide-y divide-ink/10 text-sm">{fields.map(([key, label]) => {
          const value = result.extracted?.[key];
          const labels: Record<string, string> = key === "orderNumberTime"
            ? { match: t("订单号时间与支付时间相符"), mismatch: t("订单号时间与支付时间不符"), none: t("订单号里没有可核对的时间") }
            : key === "synthid"
              ? { detected: t("检测到 AI 生成水印"), not_detected: t("未检测到水印"), unavailable: t("模型没有检测能力，已跳过") }
              : key === "recipientMatch"
                ? { match: t("与配置的收款方相符"), mismatch: t("与配置的收款方不符"), none: t("未配置或未识别收款方") }
                : { wechat: t("微信"), alipay: t("支付宝"), none: t("未发现可见篡改迹象"), suspected: t("疑似篡改"), uncertain: t("无法判断是否篡改") };
          const reason = key === "recipientMatch" && typeof result.extracted?.recipientMatchReason === "string" && result.extracted.recipientMatchReason.trim()
            ? result.extracted.recipientMatchReason.trim()
            : "";
          const baseText = key === "amountCents" && typeof value === "number" ? formatCents(value)
            : value == null ? t("未识别") : typeof value !== "string" ? JSON.stringify(value)
            : key === "platform" || key === "tampering" || key === "recipientMatch" ? labels[value] ?? value : key === "paymentTime" ? value.replace("T", " ") : value;
          const text = reason ? `${baseText}（${reason}）` : baseText;
          return <div key={key} className="grid gap-1 py-3 sm:grid-cols-[10rem_minmax(0,1fr)]"><dt className="text-ink/55">{t(label)}</dt><dd className="break-all font-mono">{text}</dd></div>;
        })}</dl>
        <p className="mt-3 text-xs text-ink/45">{result.timeZone} · {result.checkedAt}</p>
      </div> : <p className="mt-5 flex min-h-32 items-center justify-center rounded-lg bg-ink/[.02] p-5 text-center text-sm text-ink/45">{t("识别结果将显示在这里")}</p>}
    </section>
  </div>;
}
