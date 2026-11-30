import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { describeEventDisplay, eventDisplayLabels } from "@prism/core";
import { api, type DeviceEvent, type Resource } from "../../api";
import { useI18n } from "../../i18n";
import { billTime, groupByDate, shortDateLabel } from "../bill-time";
import { paymentLines } from "./payment-lines";
import { State, button, buttonQuiet, date, input, segment, useResource } from "./shared";

export type OperationScopeFilter = "all" | "non_resource" | "resource";
export type OperationCategoryFilter = "all" | "checkout" | "session" | "wallet" | "redeem" | "device" | "shop";

/** Re-exported from `@prism/core` self-declared event registry for panel action labels. */
export const actionLabels: Readonly<Record<string, string>> = eventDisplayLabels;

/**
 * Pair each request with its result so an action is one line. A result whose
 * request fell outside the loaded page is shown on its own.
 */
export function timeline(events: DeviceEvent[]) {
  const results = new Map(
    events.filter((e) => e.kind === "result" && e.operationId).map((e) => [e.operationId!, e]),
  );
  const requested = new Set(events.filter((e) => e.kind === "request").map((e) => e.operationId));
  return events
    .filter((e) => e.kind !== "result" || !requested.has(e.operationId))
    .map((event) => ({
      event: event.kind === "result" ? { ...event, kind: "request" as const } : event,
      result: event.kind === "result" ? event : event.operationId ? results.get(event.operationId) : undefined,
    }));
}

const viaLabels: Partial<Record<NonNullable<DeviceEvent["via"]>["channel"], string>> = {
  page: "扫码页",
  merchant: "商户后台",
  bot: "Bot",
  api: "接口",
  system: "平台规则",
};

const commandOutcomes: Record<string, string> = { answered: "已回复", refused: "已拒绝", failed: "出错" };

/** Who said a command to a bot, as the chat named them. */
function chatName(value: unknown): string {
  const who = (value ?? {}) as { name?: unknown; subject?: unknown };
  return typeof who.name === "string" && who.name ? who.name : typeof who.subject === "string" ? who.subject : "";
}

/** The transfer receipts of a self-service order or a refused purchase, read when it is on screen. */
export function OrderProofs({ orderId }: { orderId: string }) {
  const { t } = useI18n();
  const proofs = useResource<{ proofs: string[] }>(`gift-store/orders/${encodeURIComponent(orderId)}/proofs`);
  // A refused purchase's receipts are kept for a while only.
  if (proofs.data && !proofs.data.proofs.length) return <p className="mt-2 text-xs text-ink/45">{t("凭证图片已清理")}</p>;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {proofs.data?.proofs.map((proof, index) => <img key={index} src={proof} alt="转账凭证" className="max-h-48 max-w-full rounded-lg object-contain" />)}
    </div>
  );
}

function OperationEventRow({
  event: e,
  result,
  showGlobalTags,
  playerHref,
  timeZone,
}: {
  event: DeviceEvent;
  result?: DeviceEvent;
  showGlobalTags: boolean;
  playerHref?: (playerId: string) => string;
  timeZone?: string;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const inbound = e.kind === "signal";
  const outcome = result ? String(result.payload.outcome) : null;
  const display = e.display ?? describeEventDisplay({
    kind: e.kind,
    name: e.name,
    capability: e.capability,
    payload: e.payload,
  });
  const detail: string[] = [...display.details];
  if (result && typeof result.payload.message === "string") detail.push(result.payload.message);
  detail.push(...paymentLines(e.payload.payments, t));

  const command = e.name === "bot.command" ? e.payload : null;
  // A request turned away before it reached the device, and what happened at the shop itself.
  const refusedAction = e.kind === "signal" && e.name.endsWith(".refused") ? e.name.slice(0, -".refused".length) : null;
  const ours = e.kind === "signal" && e.origin === "platform";

  if (e.staff) {
    detail.unshift(t("员工：{name}", { name: e.staff.name ?? e.staff.id }));
  }
  if (e.player && !command) {
    detail.unshift(t("玩家：{name}", { name: e.player.name ?? e.player.id }));
  }
  if (command) {
    const from = chatName(command.from);
    const target = chatName(command.target);
    if (from) detail.push(target ? t("{from} 代 {target}", { from, target }) : from);
  } else {
    if (e.device) detail.push(t(showGlobalTags ? "资源：{name}" : "设备：{name}", { name: e.device.name ?? e.device.id }));
    const source = e.via && e.kind !== "change" ? viaLabels[e.via.channel] : undefined;
    if (source) detail.push(t("来自：{source}", { source: e.via!.resource?.name ? `${t(source)} ${e.via!.resource.name}` : t(source) }));
  }

  const statusText = command
    ? t(commandOutcomes[String(command.outcome)] ?? "已回复")
    : refusedAction
      ? t("已拒绝")
      : ours
        ? t("已完成")
        : e.kind === "signal"
          ? t("机台回报")
          : e.kind === "change"
            ? t(e.origin === "observer" ? "检测到" : "机台回报")
            : outcome === "ok"
              ? t("已完成")
              : outcome === "failed"
                ? t("失败")
                : t("结果待确认");

  const isBad = Boolean(refusedAction) || outcome === "failed" || Boolean(command && String(command.outcome) !== "answered");
  const isOk = outcome === "ok" || (ours && !refusedAction);

  const titleNode = (
    <span className="flex flex-wrap items-center gap-1.5">
      {/* Direction is the difference between "we asked" and
          "the machine reported", which is what makes a card event
          worth logging at all. */}
      {e.kind !== "change" && !command && !ours && (
        <span
          className={inbound ? "text-mint" : "text-ink/45"}
          title={inbound ? t("机台回报") : t("平台下发")}
        >
          {inbound ? "←" : "→"}
        </span>
      )}
      <span className="font-medium text-ink">{display.title}</span>
      {playerHref && e.player && !command && (
        <Link
          to={playerHref(e.player.id)}
          className="text-xs text-mint underline-offset-2 hover:underline"
        >
          {e.player.name ?? e.player.id}
        </Link>
      )}
    </span>
  );

  const effectTags = e.effects && e.effects.length > 0 ? (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {e.effects.map((effect, idx) => (
        <span
          key={`${effect.kind}-${idx}`}
          className="inline-flex items-center gap-1 rounded-md bg-ink/[0.045] px-2 py-0.5 text-[11px] text-ink/75"
        >
          <span className="font-medium text-ink/55">{effect.label}</span>
          <span>{effect.text}</span>
        </span>
      ))}
    </div>
  ) : null;

  const rawDetails = expanded ? (
    <div className="mt-2 rounded-lg border border-ink/10 bg-ink/[0.025] p-2.5 text-[11px] text-ink/70">
      <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-ink/55">
        <span>event={e.name}</span>
        <span>cap={e.capability}</span>
        <span>kind={e.kind}</span>
        <span>origin={e.origin}</span>
        <span>id={e.id}</span>
        {e.operationId && <span>op={e.operationId}</span>}
      </div>
      {Object.keys(e.payload).length > 0 && (
        <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-ink/80">
          {JSON.stringify(e.payload, null, 2)}
        </pre>
      )}
    </div>
  ) : null;

  const proofsId = e.name === "gift.purchased" ? e.payload.orderId : e.name === "gift.purchase.refused" ? e.payload.proofsId : undefined;
  const receipt = typeof proofsId === "string" ? <OrderProofs orderId={proofsId} /> : null;
  if (timeZone !== undefined) {
    const statusBadgeTone = isBad
      ? "bg-coral/10 text-coral"
      : isOk
        ? "bg-emerald-500/10 text-[#23815d] dark:text-emerald-400"
        : "bg-ink/[0.05] text-ink/60";
    return (
      <div className="flex items-start justify-between gap-3 px-3.5 py-2.5 text-sm">
        <div className="min-w-0 flex-1">
          {titleNode}
          {detail.length > 0 && (
            <p className="mt-0.5 break-words text-xs text-ink/65">{detail.join(" · ")}</p>
          )}
          {effectTags}
          {receipt}
          {rawDetails}
          <div className="mt-1">
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="text-[11px] text-ink/50 underline-offset-2 hover:text-ink hover:underline"
            >
              {t(expanded ? "收起详情" : "查看详情")}
            </button>
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusBadgeTone}`}>
            {statusText}
          </span>
          <time dateTime={e.at} className="text-[11px] text-ink/45 tabular-nums">
            {billTime(e.at, timeZone || undefined).time}
          </time>
        </div>
      </div>
    );
  }

  const statusTone = isBad ? "text-coral" : isOk ? "text-mint" : "text-ink/55";
  return (
    <div className="flex items-start justify-between gap-3 py-3 text-sm">
      <div className="min-w-0 flex-1">
        {titleNode}
        {detail.length > 0 && <p className="mt-1 break-words text-xs text-ink/70">{detail.join(" · ")}</p>}
        {effectTags}
        {receipt}
        {rawDetails}
        <div className="mt-1 flex items-center gap-3 text-xs text-ink/50 tabular-nums">
          <span>{date(e.at)}</span>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="text-ink/55 underline-offset-2 hover:text-ink hover:underline"
          >
            {t(expanded ? "收起详情" : "查看详情")}
          </button>
        </div>
      </div>
      <span className={`shrink-0 text-xs font-medium ${statusTone}`}>
        {statusText}
      </span>
    </div>
  );
}

/** Shared timeline renderer for both single-resource history and shop-wide operation history. */
export function OperationEventList({
  events,
  showGlobalTags = false,
  playerHref,
  grouped = false,
  timeZone,
}: {
  events: DeviceEvent[];
  showGlobalTags?: boolean;
  playerHref?: (playerId: string) => string;
  grouped?: boolean;
  timeZone?: string;
}) {
  const paired = useMemo(() => timeline(events), [events]);
  const todayDate = useMemo(
    () => (grouped ? billTime(new Date().toISOString(), timeZone || undefined).date : ""),
    [grouped, timeZone],
  );
  const groups = useMemo(
    () => (grouped ? groupByDate(paired, (item) => item.event.at, timeZone || undefined) : []),
    [grouped, paired, timeZone],
  );

  if (grouped) {
    return (
      <div className="grid gap-3">
        {groups.map((group) => (
          <div key={group.localDate} className="grid gap-1.5">
            <div className="px-1 text-xs font-medium text-ink/45">
              {shortDateLabel(group.localDate, todayDate)}
            </div>
            <div className="bill-entry !mb-0 !p-0 divide-y divide-ink/[0.06] overflow-hidden">
              {group.items.map(({ event, result }) => (
                <OperationEventRow
                  key={event.id}
                  event={event}
                  result={result}
                  showGlobalTags={showGlobalTags}
                  playerHref={playerHref}
                  timeZone={timeZone ?? ""}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="divide-y divide-ink/10">
      {paired.map(({ event, result }) => (
        <OperationEventRow
          key={event.id}
          event={event}
          result={result}
          showGlobalTags={showGlobalTags}
          playerHref={playerHref}
        />
      ))}
    </div>
  );
}

/** Unified event log covering both shop-wide events and single-resource filtered views. */
export function ShopOperationHistory({
  shopId,
  shopCode,
  devices,
  fixedResourceId,
  grouped = false,
  timeZone,
  compact = false,
  refreshSignal = 0,
}: {
  shopId: string;
  shopCode: string;
  devices: readonly Resource[];
  fixedResourceId?: string;
  grouped?: boolean;
  timeZone?: string;
  compact?: boolean;
  refreshSignal?: number;
}) {
  const { t } = useI18n();
  const [category, setCategory] = useState<OperationCategoryFilter>("all");
  const [resourceId, setResourceId] = useState(fixedResourceId ?? "");
  const [playerId, setPlayerId] = useState("");
  const [onlyEffects, setOnlyEffects] = useState(false);
  const [players, setPlayers] = useState<Array<{ id: string; displayName: string }>>([]);
  const [events, setEvents] = useState<DeviceEvent[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const effectiveResourceId = fixedResourceId ?? resourceId;

  useEffect(() => {
    let active = true;
    api<{ players: Array<{ id: string; displayName?: string | null }> }>(
      `/api/v1/shops/${segment(shopCode)}/staff/players`,
    )
      .then((res) => {
        if (!active) return;
        setPlayers(
          (res.players ?? []).map((p) => ({
            id: p.id,
            displayName: p.displayName?.trim() || p.id,
          })),
        );
      })
      .catch(() => {
        // Player list is optional for filtering; ignore if unavailable.
      });
    return () => {
      active = false;
    };
  }, [shopCode]);

  const load = useCallback(
    async (before?: string) => {
      setBusy(true);
      setError("");
      try {
        const params = new URLSearchParams({ shopId, category });
        if (effectiveResourceId) params.set("resourceId", effectiveResourceId);
        if (playerId) params.set("playerId", playerId);
        if (onlyEffects) params.set("onlyEffects", "1");
        if (before) params.set("before", before);
        const r = await api<{ events: DeviceEvent[]; nextCursor: string | null }>(
          `/api/v1/merchant/events?${params.toString()}`,
        );
        setEvents((previous) => (before ? [...(previous ?? []), ...r.events] : r.events));
        setNextCursor(r.nextCursor);
      } catch (e) {
        setError(e instanceof Error ? e.message : t("读取失败"));
      } finally {
        setBusy(false);
      }
    },
    [shopId, category, effectiveResourceId, playerId, onlyEffects, t],
  );

  useEffect(() => {
    setEvents(null);
    setNextCursor(null);
    void load();
  }, [load]);

  const handledRefresh = useRef(refreshSignal);
  useEffect(() => {
    if (refreshSignal === handledRefresh.current) return;
    handledRefresh.current = refreshSignal;
    void load();
  }, [refreshSignal, load]);

  return (
    <div className={compact ? "grid gap-3" : "grid gap-4"}>
      {!fixedResourceId && (
        <p className="text-xs leading-relaxed text-ink/60">
          {t("全店事件流：包含设备动作、刷卡登录、入场结账、资产与余额变动、兑换以及玩家与店铺配置变更；每条事件可展开查看完整元数据与原始载荷。")}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label={t("操作分类")}
          className={`${input} min-h-9 w-auto py-1`}
          value={category}
          onChange={(e) => setCategory(e.target.value as OperationCategoryFilter)}
        >
          <option value="all">{t("全部类型")}</option>
          <option value="checkout">{t("结账")}</option>
          <option value="session">{t("入场与计时")}</option>
          <option value="wallet">{t("余额与资产")}</option>
          <option value="redeem">{t("充值与兑换")}</option>
          <option value="device">{t("设备操作")}</option>
          <option value="shop">{t("玩家与店铺")}</option>
        </select>
        {!fixedResourceId && devices.length > 0 && (
          <select
            aria-label={t("按资源筛选")}
            className={`${input} min-h-9 w-auto max-w-48 py-1`}
            value={resourceId}
            onChange={(e) => setResourceId(e.target.value)}
          >
            <option value="">{t("所有资源")}</option>
            {devices.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
              </option>
            ))}
          </select>
        )}
        {players.length > 0 && (
          <select
            aria-label={t("按玩家筛选")}
            className={`${input} min-h-9 w-auto max-w-48 py-1`}
            value={playerId}
            onChange={(e) => setPlayerId(e.target.value)}
          >
            <option value="">{t("所有玩家")}</option>
            {players.map((player) => (
              <option key={player.id} value={player.id}>
                {player.displayName}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          aria-pressed={onlyEffects}
          onClick={() => setOnlyEffects((prev) => !prev)}
          className={`focus-ring min-h-9 rounded-xl border px-3 py-1 text-xs font-medium transition-colors ${
            onlyEffects
              ? "border-primary bg-primary text-primary-foreground"
              : "border-ink/15 bg-transparent text-ink/70 hover:text-ink"
          }`}
        >
          {t("只看数据变更")}
        </button>
      </div>

      {!events ? (
        <State error={error} />
      ) : !events.length ? (
        <State empty />
      ) : (
        <OperationEventList
          events={events}
          showGlobalTags={!fixedResourceId}
          grouped={grouped}
          timeZone={timeZone}
          playerHref={(pid) => `/merchant/${segment(shopCode)}/players?player=${segment(pid)}`}
        />
      )}
      {events && error && <p role="alert" className="text-sm text-coral">{error}</p>}
      <div className="flex gap-2">
        <button type="button" className={buttonQuiet} disabled={busy} onClick={() => void load()}>
          {t("刷新记录")}
        </button>
        {nextCursor && (
          <button type="button" className={button} disabled={busy} onClick={() => void load(nextCursor)}>
            {t(busy ? "读取中…" : "加载更多")}
          </button>
        )}
      </div>
    </div>
  );
}
