import { useRef, useState } from "react";
import { Api, type TTLockManagementField, type TTLockManagementOperation, type TTLockManagementResult } from "../../api";
import { useI18n } from "../../i18n";
import { button, input, staffMessage } from "./shared";

type Slot = { weekDays: number[]; isAllDay: boolean; startMinutes: number; endMinutes: number };
const dayLabels = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const slot = (): Slot => ({ weekDays: [1, 2, 3, 4, 5, 6, 7], isAllDay: false, startMinutes: 540, endMinutes: 1080 });
const time = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const minutes = (value: string) => { const [h, m] = value.split(":").map(Number); return h! * 60 + m!; };
const localDate = (value: number) => new Date(value - new Date(value).getTimezoneOffset() * 60000).toISOString().slice(0, 16);

function Schedule({ field, value, change, disabled }: { field: TTLockManagementField; value: Slot[]; change: (next: Slot[]) => void; disabled: boolean }) {
  const { t } = useI18n();
  const update = (index: number, patch: Partial<Slot>) => change(value.map((one, i) => i === index ? { ...one, ...patch } : one));
  return <fieldset className="grid gap-2 border-t border-line pt-3" disabled={disabled}>
    <legend className="text-xs font-medium">{t(field.label)}</legend>
    {value.map((one, index) => <div className="grid gap-2 py-2" key={index}>
      <div className="flex flex-wrap gap-3">{dayLabels.map((label, day) => <label className="flex items-center gap-1 text-xs" key={day}>
        <input type="checkbox" checked={one.weekDays.includes(day + 1)} onChange={(event) => update(index, { weekDays: event.target.checked ? [...one.weekDays, day + 1].sort() : one.weekDays.filter((d) => d !== day + 1) })} />{t(label)}
      </label>)}</div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label className="flex cursor-pointer items-center gap-2"><input type="checkbox" role="switch" className="admin-switch" checked={one.isAllDay} onChange={(event) => update(index, { isAllDay: event.target.checked })} />{t("全天")}</label>
        {!one.isAllDay && <><input aria-label={t("开始时间")} className={input} type="time" value={time(one.startMinutes)} onChange={(event) => update(index, { startMinutes: minutes(event.target.value) })} required /><span>–</span><input aria-label={t("结束时间")} className={input} type="time" value={time(one.endMinutes)} onChange={(event) => update(index, { endMinutes: minutes(event.target.value) })} required /></>}
        <button type="button" onClick={() => change(value.filter((_, i) => i !== index))}>{t("移除时段")}</button>
      </div>
    </div>)}
    {value.length < (field.max ?? 1) && <button className="justify-self-start text-xs underline" type="button" onClick={() => change([...value, slot()])}>{t("添加时段")}</button>}
  </fieldset>;
}

function OperationForm({ deviceId, operation, disabled, onChanged, onBusyChange }: { deviceId: string; operation: TTLockManagementOperation; disabled: boolean; onChanged: (command: string) => void; onBusyChange: (busy: boolean) => void }) {
  const { t } = useI18n();
  const [values, setValues] = useState<Record<string, unknown>>(() => Object.fromEntries(operation.fields.map((field) => [field.key,
    field.kind === "select" ? field.options?.[0]?.value : field.kind === "datetime" ? Date.now() + (field.key === "endDate" ? 86400000 : 0) : field.kind === "number" ? (field.key === "pageSize" ? 20 : field.min ?? 0) : field.kind === "schedule" ? [] : "",
  ])));
  const [uploadKey, setUploadKey] = useState(0);
  const imageReader = useRef<FileReader | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<TTLockManagementResult | null>(null);
  const [retry, setRetry] = useState<Parameters<typeof Api.doorManagement>[1] | null>(null);
  const set = (key: string, value: unknown) => { setValues((previous) => ({ ...previous, [key]: value })); setRetry(null); setResult(null); };
  const send = async () => {
    setError(""); setBusy(true); onBusyChange(true); setResult(null);
    const parameters = Object.fromEntries(Object.entries(values).filter(([key, value]) => {
      const field = operation.fields.find((one) => one.key === key)!;
      return field.required || (value !== "" && (!Array.isArray(value) || value.length > 0));
    }));
    const request = retry ?? { operationId: crypto.randomUUID(), command: operation.id, parameters, confirmed };
    setRetry(request);
    try {
      const response = await Api.doorManagement(deviceId, request);
      setResult(response); setRetry(null); setUploadKey((previous) => previous + 1);
      // Credentials remain only in this request and its response; clear form secrets after success.
      setValues((previous) => Object.fromEntries(Object.entries(previous).map(([key, value]) => [key, operation.fields.find((field) => field.key === key)?.kind === "password" || operation.fields.find((field) => field.key === key)?.kind === "image" ? "" : value])));
      if (!operation.readOnly) onChanged(operation.id);
    } catch (err) { setError(staffMessage(err instanceof Error ? err : new Error(String(err)))); }
    finally { setBusy(false); onBusyChange(false); }
  };
  const needsConfirmation = operation.destructive && (!operation.confirmWhen || values[operation.confirmWhen.field] === operation.confirmWhen.value);
  const hasPeriod = operation.fields.some((field) => field.key === "startDate");
  return <form className="grid gap-3 pt-3" onSubmit={(event) => { event.preventDefault(); void send(); }}>
    {hasPeriod && <label className="flex cursor-pointer items-center gap-2.5 text-xs"><input type="checkbox" role="switch" className="admin-switch" checked={values.startDate === 0 && values.endDate === 0} disabled={busy || disabled} onChange={(event) => { set("startDate", event.target.checked ? 0 : Date.now()); set("endDate", event.target.checked ? 0 : Date.now() + 86400000); }} />{t("永久有效（适用于支持永久凭据的操作）")}</label>}
    {operation.fields.map((field) => field.kind === "schedule"
      ? <Schedule key={field.key} field={field} value={(values[field.key] as Slot[]) ?? []} change={(value) => set(field.key, value)} disabled={busy || disabled} />
      : <label key={field.key} className="grid gap-1 text-xs"><span>{t(field.label)}{field.required && " *"}</span>
        {field.kind === "image" ? <input key={`${field.key}:${uploadKey}`} type="file" accept="image/jpeg,image/png,image/bmp,.bmp" className={input} required disabled={busy || disabled}
          onChange={(event) => {
            imageReader.current?.abort();
            const file = event.target.files?.[0];
            set(field.key, ""); setError("");
            if (!file) return;
            if (file.size < 300 * 1024 || file.size > 2 * 1024 * 1024) { setError(t("请选择 300KB–2MB 的照片")); return; }
            const reader = new FileReader();
            imageReader.current = reader;
            reader.onload = () => set(field.key, String(reader.result).replace("data:image/x-ms-bmp;", "data:image/bmp;"));
            reader.onerror = () => setError(t("照片读取失败，请重新选择"));
            reader.readAsDataURL(file);
          }} /> : field.kind === "select" ? <select className={input} value={String(values[field.key] ?? "")} disabled={busy || disabled} onChange={(event) => set(field.key, Number(event.target.value))}>{field.options?.map((option) => <option key={option.value} value={option.value}>{t(option.label)}</option>)}</select>
          : <input className={input} type={field.kind === "datetime" ? "datetime-local" : field.kind === "number" ? "number" : field.kind === "password" ? "password" : "text"}
            autoComplete="off" required={field.required} min={field.kind === "number" ? field.min : undefined} max={field.kind === "number" ? field.max : undefined}
            minLength={field.kind === "password" || field.kind === "text" ? field.min : undefined} maxLength={field.kind === "password" || field.kind === "text" ? field.max : undefined} pattern={field.pattern}
            value={field.kind === "datetime" ? (values[field.key] ? localDate(Number(values[field.key])) : "") : String(values[field.key] ?? "")}
            disabled={busy || disabled || field.kind === "datetime" && values[field.key] === 0}
            onChange={(event) => set(field.key, field.kind === "datetime" ? (event.target.value ? new Date(event.target.value).getTime() : 0) : field.kind === "number" ? Number(event.target.value) : event.target.value)} />}
      </label>)}
    {needsConfirmation && <label className="flex gap-2 text-xs text-coral"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} disabled={busy || disabled} required />{t("我确认执行此操作，包括可能删除或撤销开门凭据")}</label>}
    {error && <p role="alert" className="text-xs text-coral">{error}</p>}
    <button type="submit" className={`${button} justify-self-start`} disabled={busy || disabled || !!needsConfirmation && !confirmed || operation.fields.some((field) => field.kind === "image" && !values[field.key])}>{busy ? t("操作中…") : retry ? t("重试同一请求") : t(operation.readOnly ? "查询" : "执行操作")}</button>
    {result && <div role="status" className="grid gap-2 text-xs">
      <p>{t(result.replayed ? "此请求已经完成，未重复下发；请重新查询获取结果。" : operation.readOnly ? "查询完成" : operation.asyncDelivery ? "已提交，等待门锁唤醒后生效，请稍后查询确认。" : "操作已完成")}</p>
      {result.result?.total !== undefined && <p>{t("总条数")}: {result.result.total}{result.result.pages !== undefined && ` · ${result.result.pageNo ?? 1} / ${result.result.pages}`}</p>}
      {result.result?.rows.map((row, index) => <dl key={index} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 border-t border-line py-2">{row.map((field) => <div key={field.label} className="contents"><dt className="text-ink/55">{t(field.label)}</dt><dd className="break-all select-text">{/^\d{4}-\d{2}-\d{2}T/.test(field.value) ? new Date(field.value).toLocaleString() : field.value}</dd></div>)}</dl>)}
      {operation.readOnly && result.result?.rows.length === 0 && <p>{t("没有记录")}</p>}
    </div>}
  </form>;
}

export function DoorManagement({ deviceId, disabled, onChanged }: { deviceId: string; disabled: boolean; onChanged: (command: string) => void }) {
  const { t } = useI18n();
  const [executing, setExecuting] = useState(false);
  const [operations, setOperations] = useState<TTLockManagementOperation[] | null>(null);
  const [selected, setSelected] = useState("clock.read");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const load = async () => {
    if (operations || loading || disabled) return;
    setLoading(true); setError("");
    try { setOperations((await Api.doorManagementCatalog(deviceId)).operations); }
    catch (err) { setError(staffMessage(err instanceof Error ? err : new Error(String(err)))); }
    finally { setLoading(false); }
  };
  const operation = operations?.find((one) => one.id === selected);
  return <details className="border-t border-line pt-3" onToggle={(event) => { if (event.currentTarget.open) void load(); }}>
    <summary className="cursor-pointer text-sm font-medium">{t("更多远程功能")}</summary>
    <p className="py-2 text-xs text-ink/55">{t("支持范围取决于门锁型号和网关连接。起止日期使用当前浏览器时区，每周时段以门锁当地时间为准。")}</p>
    {loading && <p className="text-xs">{t("加载中…")}</p>}
    {error && <div className="text-xs text-coral" role="alert">{error}<button type="button" className="ml-2 underline" onClick={() => void load()}>{t("重试")}</button></div>}
    {operations && <select aria-label={t("远程功能")} className={input} value={selected} onChange={(event) => setSelected(event.target.value)} disabled={disabled || executing}>
      {[...new Set(operations.map((one) => one.group))].map((group) => <optgroup key={group} label={t(group)}>{operations.filter((one) => one.group === group).map((one) => <option key={one.id} value={one.id}>{t(one.label)}</option>)}</optgroup>)}
    </select>}
    {operation && <OperationForm key={`${deviceId}:${operation.id}`} deviceId={deviceId} operation={operation} disabled={disabled} onChanged={onChanged} onBusyChange={setExecuting} />}
  </details>;
}
