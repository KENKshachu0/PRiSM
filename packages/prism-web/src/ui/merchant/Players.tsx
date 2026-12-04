import { shopApi } from "../BillingPages";
import { browserCheckoutPreview } from "../../browser-billing";
import { BillTotal, BillTimeline } from "../BillTimeline";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Plus, RefreshCw } from "lucide-react";
import { useI18n } from "../../i18n";
import {
  ActionForm,
  Field,
  Modal,
  State,
  Table,
  button,
  cell,
  date,
  formatIdentityDisplayName,
  input,
  money,
  primary,
  segment,
  useMerchant,
  useResource,
  useStaffApi,
  type Asset,
  type LivePlayer,
  type Player,
  type Preview,
} from "./shared";

import { LivePlayers } from "./LivePlayers";
import { Cashier } from "./Cashier";
import { ledgerWhy, type LedgerWhy } from "./ledger-reason";

type Holdings = {
  holdings: {
    id: string;
    assetName: string;
    quantity: number;
    expiresAt: string | null;
  }[];
  ledgerEntries: {
    id: string;
    assetName: string;
    delta: number;
    reason: string;
    createdAt: string;
    event: LedgerWhy["event"];
  }[];
};
type History = {
  sessions: {
    sessionId: string;
    startedAt: string;
    endedAt: string | null;
    total: number | null;
  }[];
};
export function Players({ live = false }: { live?: boolean }) {
  const { t } = useI18n();
  const { can, shopCode, cashierEnabled } = useMerchant();
  const canReadPlayers = can("players.read");
  const canManagePlayers = can("players.manage");
  const canOperateSessions = can("sessions.operate");
  const identityText = (identity: NonNullable<Player["identities"]>[number]) => {
    const label = formatIdentityDisplayName(identity, t);
    const providerLabel =
      identity.provider === "web-account"
        ? t("PRiSM 账号")
        : identity.provider === "cashier"
          ? t("前台档案")
          : identity.provider;
    return `${providerLabel}: ${label ? `${label} · ` : ""}${identity.subject}`;
  };
  const request = useStaffApi();
  const list = useResource<{ players: Player[] }>(live ? null : "players");
  const onSite = useResource<{ players: LivePlayer[]; billingSnapshot?: unknown }>(live ? "live-players" : null);
  const [search, setSearch] = useState("");
  const [create, setCreate] = useState(false);
  const [bind, setBind] = useState(false);
  const [params, setParams] = useSearchParams();
  const players: Player[] | undefined = live ? onSite.data?.players.map(p => ({
    id: p.playerId, paymentMode: p.paymentMode, displayName: p.displayName, defaultName: p.defaultName, status: p.status, walletTotal: p.walletTotal,
    identities: p.identities, activeSessionId: p.sessions.find(s => !s.endedAt)?.id ?? null,
  })) : list.data?.players;
  const playerParam = params.get("player");
  const selected = players?.find(
    (p) => p.id === playerParam || (!!playerParam && (p.displayName === playerParam || p.defaultName === playerParam)),
  );
  const refresh = () => {
    list.reload();
    onSite.reload();
  };
  const rows = players?.filter(
    (player) =>
      `${player.id} ${player.defaultName ?? ""} ${player.displayName} ${player.identities?.map((i) => `${identityText(i)} ${i.provider}:${i.subject}`).join(" ")}`
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const visibleIds = new Set(rows?.map(p => p.id));
  return (
    <div className="grid gap-5">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="mr-auto text-xl font-semibold">
          {t(live ? "在店玩家" : "玩家")}
          {rows && (
            <span className="ml-2 text-base font-normal text-ink/50">
              {rows.length}
            </span>
          )}
        </h2>
        <button className={button} onClick={refresh} aria-label={t("刷新")}>
          <RefreshCw size={16} />
        </button>
        {canManagePlayers && (
          <button className={button} onClick={() => setBind(true)}>
            {t("绑定账号")}
          </button>
        )}
        {canManagePlayers && (
          <button className={primary} onClick={() => setCreate(true)}>
            <Plus size={16} />
            {t("添加玩家")}
          </button>
        )}
      </div>
      {live && cashierEnabled && canOperateSessions && <Cashier onChanged={refresh} />}
      <input
        className={`${input} max-w-md`}
        type="search"
        placeholder={t("搜索昵称或平台身份")}
        aria-label={t("搜索玩家")}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {list.error || onSite.error ? (
        <State error={list.error || onSite.error} />
      ) : !rows ? (
        <State />
      ) : !rows.length ? (
        <State empty />
      ) : live ? (
        <LivePlayers players={onSite.data!.players} visibleIds={visibleIds} billingSnapshot={onSite.data!.billingSnapshot}
          refresh={refresh} onManage={id => setParams({ player: id })} />
      ) : (
        <>
          <div className="divide-y divide-ink/10 rounded-xl bg-panel md:hidden">
            {rows.map((player) => {
              return (
                <button
                  key={player.id}
                  className="focus-ring grid w-full grid-cols-[1fr_auto] gap-2 p-4 text-left"
                  onClick={() => setParams({ player: player.id })}
                >
                  <span className="font-semibold">{player.displayName}</span>
                  <span className="tabular-nums">
                    {money(player.walletTotal)}
                  </span>
                  <span className="text-xs text-ink/50">
                    {
                      player.identities?.map(identityText).join(" · ")
                    }
                  </span>
                  <span className="text-right text-xs text-ink/50">
                    {t("余额")}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="hidden md:block">
            <Table
              headers={[
                "玩家",
                "余额",
                "状态",
                "操作",
              ]}
            >
              {rows.map((player) => {
                return (
                  <tr key={player.id}>
                    <td className={cell}>
                      <button
                        className="focus-ring rounded text-left font-medium hover:underline"
                        onClick={() => setParams({ player: player.id })}
                      >
                        {player.displayName}
                      </button>
                      <p className="mt-1 text-xs text-ink/50">
                        {
                          player.identities?.map(identityText).join(" · ")
                        }
                      </p>
                    </td>
                    <td className={cell}>{money(player.walletTotal)}</td>
                      <td className={cell}>
                        {t(
                          player.status !== "active"
                            ? "已停用"
                            : player.activeSessionId || player.hasUnpaidSession
                              ? "在店"
                              : "正常",
                        )}
                      </td>
                    <td className={cell}>
                      <button
                        className={button}
                        onClick={() => setParams({ player: player.id })}
                      >
                        {t("查看")}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </Table>
          </div>
        </>
      )}
      {live && canReadPlayers && (
        <Link
          to={`/merchant/${shopCode}/players`}
          className="w-fit text-sm underline underline-offset-4"
        >
          {t("全部玩家")}
        </Link>
      )}
      {bind && (
        <Modal title="绑定账号" close={() => setBind(false)}>
          <ActionForm
            label="确认绑定"
            done={() => { setBind(false); refresh(); }}
            submit={(form) => request("platform-binding/confirm", "POST", {
              code: String(form.get("code")).trim().toUpperCase(),
              provider: String(form.get("provider")).trim(),
              subject: String(form.get("subject")).trim(),
            })}
          >
            <Field label="玩家验证码">
              <input className={input} name="code" required maxLength={8}
                autoCapitalize="characters" autoComplete="off"
                pattern="[23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjklmnpqrstuvwxyz]{8}" />
            </Field>
            <Field label="平台标识"><input className={input} name="provider" required pattern="[a-z][a-z0-9_-]{0,63}" placeholder="onebot" /></Field>
            <Field label="身份值"><input className={input} name="subject" required maxLength={256} /></Field>
          </ActionForm>
        </Modal>
      )}
      {create && (
        <Modal title="添加玩家" close={() => setCreate(false)}>
          <ActionForm
            done={() => {
              setCreate(false);
              refresh();
            }}
            submit={async (form) => {
              await request("players", "POST", {
                displayName: form.get("name"),
              });
            }}
          >
            <Field label="昵称">
              <input className={input} name="name" required maxLength={80} />
            </Field>
          </ActionForm>
        </Modal>
      )}
      {selected && (
        <PlayerDetail
          key={selected.id}
          player={selected}
          active={live || !!selected.activeSessionId || !!selected.hasUnpaidSession}
          close={() => setParams({})}
          refresh={refresh}
        />
      )}
    </div>
  );
}
function PlayerDetail({
  player,
  active,
  close,
  refresh,
}: {
  player: Player;
  active: boolean;
  close: () => void;
  refresh: () => void;
}) {
  const { t } = useI18n();
  const { can, shopCode, cashierEnabled, timeZone, privacyModeEnabled } = useMerchant();
  const canManagePlayers = can("players.manage");
  const canAdjustBalance = can("players.balance");
  const canOperateSessions = can("sessions.operate");
  const request = useStaffApi();
  const base = `players/${segment(player.id)}`;
  const playerOptions = useResource<{
    options: { excludeFromReports: boolean; privacyMode: boolean };
    meta: { isStaff: boolean; privacyModeEnabled: boolean };
  }>(`${base}/options`);
  const [optionSaving, setOptionSaving] = useState(false);
  const assets = useResource<Holdings>(`${base}/assets`);
  const history = useResource<History>(`${base}/sessions/history`);
  const definitions = useResource<{ assetDefinitions: Asset[] }>(
    canAdjustBalance ? "asset-definitions" : null,
  );
  const [action, setAction] = useState<
    "wallet" | "entry" | "checkout" | "identity" | "status" | "grant" | null
  >(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const quoteRequest = useRef<AbortController | null>(null);
  useEffect(() => () => { quoteRequest.current?.abort(); }, []);
  const done = () => {
    setAction(null);
    setPreview(null);
    playerOptions.reload();
    assets.reload();
    history.reload();
    refresh();
  };
  async function updatePlayerOption(patch: { excludeFromReports?: boolean; privacyMode?: boolean }) {
    setOptionSaving(true);
    setError("");
    try {
      await request(`${base}/options`, "PUT", patch);
      playerOptions.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setOptionSaving(false);
    }
  }
  async function checkout() {
    if (busy) return;
    setBusy(true);
    setError("");
    const controller = new AbortController();
    quoteRequest.current = controller;
    try {
      const result = await browserCheckoutPreview(shopApi(shopCode, `staff/${base}/billing-inputs`), shopApi(shopCode, `staff/${base}/checkout/preview`), controller.signal);
      if (controller.signal.aborted) return;
      setPreview(result);
      setAction("checkout");
    } catch (e) {
      if (!controller.signal.aborted) setError((e as Error).message);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <Modal title={player.displayName} close={close}>
      <div className="mb-5 flex flex-wrap items-baseline justify-between gap-3">
        <span className="text-sm text-ink/60">{t(player.paymentMode === "cashier" ? "现场收款 · 无预存资产" : "余额")}</span>
        <strong className="text-3xl font-semibold tabular-nums">
          {money(player.walletTotal)}
        </strong>
      </div>
      {error && (
        <p role="alert" className="mb-4 text-sm text-coral">
          {error}
        </p>
      )}
      {canOperateSessions && cashierEnabled && player.paymentMode === "cashier" && <Link className={`${primary} mb-5`} to={`/merchant/${segment(shopCode)}/dashboard?cashierPlayer=${segment(player.id)}`}>{t("前台收银")}</Link>}
      {(canAdjustBalance || canOperateSessions) && player.paymentMode !== "cashier" && (
        <div className="mb-5 flex flex-wrap gap-2">
          {canAdjustBalance && (
            <button className={primary} onClick={() => setAction("wallet")}>
              {t("充值 / 扣款")}
            </button>
          )}
          {canOperateSessions && (
            <button
              className={button}
              disabled={busy || player.status !== "active"}
              onClick={() => (active ? checkout() : setAction("entry"))}
            >
              {t(active ? "结账" : "入场")}
            </button>
          )}
          {canAdjustBalance && (
            <button className={button} onClick={() => setAction("grant")}>
              {t("发放资产")}
            </button>
          )}
        </div>
      )}
      {action === "wallet" && (
        <ActionForm
          done={done}
          label="确认调整"
          submit={(f) =>
            f.get("direction") === "minus"
              ? request(`${base}/wallet/adjustment`, "POST", {
                  amount: -Number(f.get("amount")),
                  reason: f.get("reason"),
                })
              : request(`${base}/assets/grants`, "POST", {
                  reason: f.get("reason"),
                  grants: [
                    {
                      assetType: "currency",
                      assetCode: f.get("account"),
                      amount: Number(f.get("amount")),
                      mergeStrategy: "stack",
                      activeAt: null,
                      expiresAt: null,
                    },
                  ],
                })
          }
        >
          <div className="grid grid-cols-2 gap-3">
            <Field label="操作">
              <select className={input} name="direction">
                <option value="plus">{t("充值")}</option>
                <option value="minus">{t("扣款")}</option>
              </select>
            </Field>
            <Field label="金额">
              <input
                className={input}
                name="amount"
                type="number"
                min="0.01"
                step="0.01"
                required
              />
            </Field>
          </div>
          <Field label="充值账户">
            <select
              className={input}
              name="account"
              required
              defaultValue="paid"
            >
              {definitions.data?.assetDefinitions
                .filter((a) => a.type === "currency" && a.status !== "archived")
                .map((a) => (
                  <option value={a.code} key={a.code}>
                    {a.name}
                  </option>
                ))}
            </select>
          </Field>
          <Field label="备注">
            <input className={input} name="reason" required maxLength={200} />
          </Field>
        </ActionForm>
      )}
      {action === "entry" && (
        <ActionForm
          done={done}
          label="确认入场"
          submit={() => request(`${base}/session/start`, "POST", {})}
        >
          <p className="text-sm">{t("按店铺入场规则开始计费。")}</p>
        </ActionForm>
      )}
      {action === "checkout" && preview && (
        <ActionForm
          done={done}
          label="确认结账"
          submit={() => request(`${base}/checkout/confirm`, "POST", {})}
        >
          <BillTotal preview={preview} />
          <BillTimeline preview={preview} timeZone={timeZone || undefined} />
          <p className="text-sm text-ink/60">
            {t("结账后余额")} {money(preview.wallet.balanceAfter)}
          </p>
        </ActionForm>
      )}
      {action === "grant" && (
        <ActionForm
          done={done}
          label="确认发放"
          submit={(f) => {
            const [assetType, assetCode] = String(f.get("asset")).split("|");
            return request(`${base}/assets/grants`, "POST", {
              reason: f.get("reason"),
              grants: [
                {
                  assetType,
                  assetCode,
                  amount: Number(f.get("amount")),
                  mergeStrategy: "stack",
                  activeAt: null,
                  expiresAt: null,
                },
              ],
            });
          }}
        >
          <Field label="资产">
            <select name="asset" className={input} required>
              {definitions.data?.assetDefinitions
                .filter((a) => a.status !== "archived")
                .map((a) => (
                  <option
                    key={`${a.type}:${a.code}`}
                    value={`${a.type}|${a.code}`}
                  >
                    {a.name}
                  </option>
                ))}
            </select>
          </Field>
          <Field label="数量">
            <input
              className={input}
              type="number"
              name="amount"
              min="0.01"
              step="0.01"
              required
              defaultValue="1"
            />
          </Field>
          <Field label="备注">
            <input className={input} name="reason" required />
          </Field>
        </ActionForm>
      )}
      {action && (
        <button
          className={`${button} mt-3`}
          onClick={() => {
            setAction(null);
            setPreview(null);
          }}
        >
          {t("取消")}
        </button>
      )}
      <div className="mt-6 grid gap-5">
        <details open>
          <summary className="cursor-pointer py-2 font-medium">
            {t("资产")}
          </summary>
          {assets.error ? (
            <State error={assets.error} />
          ) : (
            assets.data?.holdings.map((h) => (
              <div
                key={h.id}
                className="flex justify-between gap-3 border-b border-ink/10 py-3 text-sm"
              >
                <span>
                  {h.assetName}
                  <small className="block text-ink/50">
                    {h.expiresAt && date(h.expiresAt)}
                  </small>
                </span>
                {h.quantity}
              </div>
            ))
          )}
        </details>
        <details>
          <summary className="cursor-pointer py-2 font-medium">
            {t("消费记录")}
          </summary>
          {history.data?.sessions.map((s) => (
            <div
              key={s.sessionId}
              className="flex justify-between gap-3 border-b border-ink/10 py-3 text-sm"
            >
              <span>{date(s.startedAt)}</span>
              <span>{s.endedAt ? money(s.total) : t("进行中")}</span>
            </div>
          ))}
          {history.error && <State error={history.error} />}
        </details>
        <details>
          <summary className="cursor-pointer py-2 font-medium">
            {t("资产流水")}
          </summary>
          {assets.data?.ledgerEntries.map((e) => (
            <div
              key={e.id}
              className="grid grid-cols-[1fr_auto] gap-1 border-b border-ink/10 py-3 text-sm"
            >
              <span>
                {e.assetName} · {ledgerWhy(e, t).join(" · ")}
              </span>
              <span>
                {e.delta > 0 ? "+" : ""}
                {money(e.delta)}
              </span>
              <small className="text-ink/50">{date(e.createdAt)}</small>
            </div>
          ))}
        </details>
        <details open>
          <summary className="cursor-pointer py-2 font-medium">
            {t("选项")}
          </summary>
          {playerOptions.data && (
            <div className="my-2 grid gap-2.5">
              <label className="flex items-center justify-between gap-3 text-sm">
                <span>{t(playerOptions.data.meta.isStaff ? "店员自动排除统计" : "排除经营统计")}</span>
                <input
                  type="checkbox"
                  role="switch"
                  className="admin-switch"
                  checked={playerOptions.data.options.excludeFromReports}
                  disabled={!canManagePlayers || optionSaving || playerOptions.data.meta.isStaff}
                  onChange={(e) => void updatePlayerOption({ excludeFromReports: e.target.checked })}
                />
              </label>
              <label className="flex items-center justify-between gap-3 text-sm">
                <span>
                  {t("隐私模式")}
                  {!(playerOptions.data.meta.privacyModeEnabled ?? privacyModeEnabled) && (
                    <span className="ml-1.5 text-xs text-ink/50">{t("（店铺未开启隐私模式，暂不生效）")}</span>
                  )}
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  className="admin-switch"
                  checked={playerOptions.data.options.privacyMode}
                  disabled={!canManagePlayers || optionSaving}
                  onChange={(e) => void updatePlayerOption({ privacyMode: e.target.checked })}
                />
              </label>
            </div>
          )}
          {playerOptions.error && <button className={button} onClick={playerOptions.reload}>{t("重试")}</button>}
        </details>
        <details>
          <summary className="cursor-pointer py-2 font-medium">
            {t("身份与状态")}
          </summary>
          {player.identities?.map((i) => (
            <p className="my-2 text-sm" key={`${i.provider}:${i.subject}`}>
              {i.provider === "web-account" ? t("PRiSM 账号") : i.provider}:{" "}
              {i.displayName && <span>{i.displayName} · </span>}{i.subject}
            </p>
          ))}
          {canManagePlayers && (
            <div className="mt-4 grid gap-5">
              <p className="text-sm text-ink/50">{t("PRiSM 账号通过绑定码关联")}</p>
              <ActionForm
                done={done}
                label="绑定平台身份"
                submit={(f) =>
                  request(`${base}/identities`, "POST", {
                    provider: String(f.get("provider")).trim(),
                    subject: String(f.get("subject")).trim(),
                  })
                }
              >
                <Field label="平台标识"><input className={input} name="provider" required pattern="[a-z][a-z0-9_-]{0,63}" placeholder="onebot" /></Field>
                <Field label="身份值"><input className={input} name="subject" required maxLength={256} /></Field>
              </ActionForm>
              <ActionForm
                done={done}
                label="更新状态"
                submit={(f) =>
                  request(`${base}/status`, "PATCH", {
                    status: f.get("status"),
                  })
                }
              >
                <Field label="状态">
                  <select
                    className={input}
                    name="status"
                    defaultValue={player.status}
                  >
                    <option value="active">{t("正常")}</option>
                    <option value="disabled">{t("停用")}</option>
                    <option value="banned">{t("封禁")}</option>
                  </select>
                </Field>
              </ActionForm>
            </div>
          )}
        </details>
      </div>
    </Modal>
  );
}
