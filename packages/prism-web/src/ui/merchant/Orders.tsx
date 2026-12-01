import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { DeviceEvent } from "../../api";
import { useI18n } from "../../i18n";
import { billTime } from "../bill-time";
import { OrderProofs } from "./OperationHistory";
import { paymentLines } from "./payment-lines";
import { ActionForm, Field, Modal, State, button, buttonQuiet, input, segment, staffMessage, useMerchant, useStaffApi } from "./shared";

type OrderType = "purchase" | "redeem" | "kiosk";
type Order = DeviceEvent & {
  type: OrderType;
  /** Set while staff's voiding of it stands. */
  voided: { at: string; staff: { id: string; name: string | null } | null; reason: string | null } | null;
};

const TYPE_LABELS: Record<OrderType, string> = { purchase: "充值购买", redeem: "兑换码兑换", kiosk: "小卖铺兑换" };

type TypeFilter = "all" | OrderType;
type StatusFilter = "all" | "valid" | "voided";
const TYPE_FILTERS: ReadonlyArray<readonly [TypeFilter, string]> = [["all", "全部类型"], ["purchase", "充值购买"], ["redeem", "兑换码兑换"], ["kiosk", "小卖铺兑换"]];
const STATUS_FILTERS: ReadonlyArray<readonly [StatusFilter, string]> = [["all", "全部状态"], ["valid", "有效"], ["voided", "已否决"]];

const text = (value: unknown) => (typeof value === "string" && value ? value : null);

/** What the player got and what it took, as the order's event says it. */
function summaryOf(order: Order, t: (message: string, values?: Record<string, string | number>) => string): string[] {
  const { payload } = order;
  const parts = order.type === "purchase"
    ? [text(payload.presentName), typeof payload.price === "number" ? `¥${(payload.price / 100).toFixed(2)}` : null]
    : order.type === "redeem"
      ? [text(payload.presentName), text(payload.code) ? t("兑换码 {code}", { code: String(payload.code) }) : null]
      : [text(payload.summary), text(payload.costSummary) ? t("花费 {cost}", { cost: String(payload.costSummary) }) : null, text(payload.resourceName)];
  return parts.filter((part): part is string => !!part);
}

function Choices<Value extends string>({ label, options, value, onChange }: {
  label: string; options: ReadonlyArray<readonly [Value, string]>; value: Value; onChange(next: NoInfer<Value>): void;
}) {
  const { t } = useI18n();
  return (
    <div role="group" aria-label={label} className="inline-flex flex-wrap rounded-xl bg-ink/[0.045] p-0.5 text-xs">
      {options.map(([key, name]) => (
        <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}
          className={`focus-ring rounded-[10px] px-3 py-1.5 font-medium transition-colors ${value === key ? "bg-primary text-primary-foreground" : "text-ink/65 hover:text-ink"}`}>
          {t(name)}
        </button>
      ))}
    </div>
  );
}

function OrderRow({ order, onMark }: { order: Order; onMark(): void }) {
  const { t } = useI18n();
  const { shopCode, timeZone, can, canAny } = useMerchant();
  const canManageOrders = can("orders.manage");
  const canSeePlayers = canAny("players.read", "sessions.read");
  const [showProofs, setShowProofs] = useState(false);
  const at = billTime(order.at, timeZone || undefined);
  const orderNumber = order.type === "purchase" ? text(order.payload.orderId) : null;
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3 text-sm">
      <div className="grid min-w-0 flex-1 gap-1">
        <p className="flex flex-wrap items-center gap-1.5">
          <span className="rounded-full bg-ink/[0.05] px-2 py-0.5 text-[11px] font-medium text-ink/70">{t(TYPE_LABELS[order.type])}</span>
          {order.player && (
            canSeePlayers ? (
              <Link to={`/merchant/${segment(shopCode)}/players?player=${segment(order.player.id)}`} className="font-medium text-ink underline-offset-2 hover:underline">
                {order.player.name ?? order.player.id}
              </Link>
            ) : (
              <span className="font-medium text-ink">{order.player.name ?? order.player.id}</span>
            )
          )}
          {order.voided && <span className="rounded-full bg-coral/10 px-2 py-0.5 text-[11px] font-medium text-coral">{t("已否决")}</span>}
        </p>
        <p className={`break-words ${order.voided ? "text-ink/50 line-through" : "text-ink"}`}>{summaryOf(order, t).join(" · ")}</p>
        {paymentLines(order.payload.payments, t).map((line) => <p key={line} className="break-all text-xs text-ink/65 tabular-nums">{line}</p>)}
        {order.voided && (
          <p className="break-words text-xs text-coral">
            {[order.voided.reason ? t("原因：{reason}", { reason: order.voided.reason }) : null,
              order.voided.staff ? t("员工：{name}", { name: order.voided.staff.name ?? order.voided.staff.id }) : null,
              `${billTime(order.voided.at, timeZone || undefined).date} ${billTime(order.voided.at, timeZone || undefined).time}`].filter(Boolean).join(" · ")}
          </p>
        )}
        <p className="text-xs text-ink/45 tabular-nums">{at.date} {at.time}{orderNumber ? ` · ${t("订单：{id}", { id: orderNumber })}` : ""}</p>
        {showProofs && orderNumber && <OrderProofs orderId={orderNumber} />}
      </div>
      <div className="flex shrink-0 gap-2">
        {orderNumber && (
          <button type="button" className={buttonQuiet} aria-expanded={showProofs} onClick={() => setShowProofs((shown) => !shown)}>
            {t(showProofs ? "收起凭证" : "查看凭证")}
          </button>
        )}
        {canManageOrders && <button type="button" className={button} onClick={onMark}>{t(order.voided ? "撤销否决" : "否决")}</button>}
      </div>
    </li>
  );
}

/** The shop's orders: every event in which a player got something, which staff can void. */
export function ShopOrders({ refreshSignal = 0 }: { refreshSignal?: number }) {
  const { t } = useI18n();
  const request = useStaffApi();
  const [type, setType] = useState<TypeFilter>("all");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [marking, setMarking] = useState<Order | null>(null);

  const load = useCallback(async (before?: string) => {
    setBusy(true);
    setError("");
    try {
      const params = new URLSearchParams({ type, status, ...(before ? { before } : {}) });
      const page = await request<{ orders: Order[]; nextCursor: string | null }>(`orders?${params.toString()}`);
      setOrders((previous) => (before ? [...(previous ?? []), ...page.orders] : page.orders));
      setNextCursor(page.nextCursor);
    } catch (failure) {
      setError(failure instanceof Error ? staffMessage(failure) : t("读取失败"));
    } finally {
      setBusy(false);
    }
  }, [type, status, request, t]);

  useEffect(() => {
    setOrders(null);
    setNextCursor(null);
    void load();
  }, [load, refreshSignal]);

  return (
    <div className="grid gap-4">
      <p className="text-xs leading-relaxed text-ink/60">
        {t("玩家的充值购买、兑换码兑换和小卖铺兑换。否决只把订单标记为无效，已发放或已扣除的物品不变。")}
      </p>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Choices label={t("订单类型")} options={TYPE_FILTERS} value={type} onChange={setType} />
        <Choices label={t("订单状态")} options={STATUS_FILTERS} value={status} onChange={setStatus} />
      </div>
      {!orders ? (
        <State error={error} />
      ) : !orders.length ? (
        <State empty />
      ) : (
        <ul className="divide-y divide-ink/10">
          {orders.map((order) => <OrderRow key={order.id} order={order} onMark={() => setMarking(order)} />)}
        </ul>
      )}
      {orders && error && <p role="alert" className="text-sm text-coral">{error}</p>}
      <div className="flex gap-2">
        <button type="button" className={buttonQuiet} disabled={busy} onClick={() => void load()}>{t("刷新记录")}</button>
        {nextCursor && (
          <button type="button" className={button} disabled={busy} onClick={() => void load(nextCursor)}>{t(busy ? "读取中…" : "加载更多")}</button>
        )}
      </div>
      {marking && (
        <Modal title={marking.voided ? "撤销否决" : "否决订单"} close={() => setMarking(null)}>
          <ActionForm
            label={marking.voided ? "确认撤销否决" : "确认否决"}
            done={() => { setMarking(null); void load(); }}
            submit={(form) => request(`orders/${segment(marking.id)}/${marking.voided ? "restore" : "void"}`, "POST",
              marking.voided ? {} : { reason: String(form.get("reason") ?? "").trim() || undefined })}
          >
            <p className="text-sm text-ink/70">{[marking.player?.name ?? marking.player?.id, ...summaryOf(marking, t)].filter(Boolean).join(" · ")}</p>
            {marking.voided ? (
              <p className="text-sm text-ink/60">{t("撤销后订单重新记为有效。")}</p>
            ) : (
              <>
                <p className="text-sm text-ink/60">{t("订单会标记为无效。玩家的物品不会扣回，需要处理请到玩家页调整。")}</p>
                <Field label="原因（可选）">
                  <input name="reason" className={input} maxLength={500} placeholder={t("例如：没有收到这笔付款")} />
                </Field>
              </>
            )}
          </ActionForm>
        </Modal>
      )}
    </div>
  );
}
