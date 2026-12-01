import { QRCodeSVG } from "qrcode.react";
import { readPaymentQrLinks } from "./payment-qr";
import { X } from "lucide-react";
import { ReceiptProofSettings } from "./ReceiptProofSettings";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  Gift,
  Layers,
  Link2,
  Pencil,
  Plus,
  QrCode,
  RotateCcw,
  Save,
  Store,
  Trash2,
} from "lucide-react";
import { useI18n } from "../../i18n";
import { availabilityLabel } from "./AssetDetails";
import type { Present } from "./asset-types";
import {
  MAX_GIFT_STORE_OFFERS,
  MAX_GIFT_STORE_SORT_ORDER,
  centsToYuanInput,
  formatCents,
  groupOffersBySection,
  isValidYuanDraft,
  moveOfferInSection,
  parseYuanToCents,
  sortStoreOffers,
} from "./gift-store-price";
import {
  Field,
  Modal,
  ActionForm,
  NumberInput,
  State,
  button,
  buttonQuiet,
  input,
  primary,
  staffMessage,
  useMerchant,
  useResource,
  useStaffApi,
  type Asset,
} from "./shared";

type Offer = {
  presentId: string;
  enabled: boolean;
  price: number;
  section: string;
  sortOrder: number;
};

type PurchaseChannel = { label: string; url: string };

type ApiOffer = Omit<Offer, "enabled"> & { enabled: boolean | number };

const compactBtn = `${button} !min-h-9 !rounded-xl !px-3 !py-1.5 !text-xs`;

function normalizeOffers(raw: readonly ApiOffer[]): Offer[] {
  return sortStoreOffers(
    raw.map((o) => ({
      presentId: o.presentId,
      enabled: Boolean(o.enabled),
      price: o.price,
      section: o.section ?? "",
      sortOrder: Number.isFinite(o.sortOrder) ? o.sortOrder : 0,
    })),
  );
}

function serializeOffers(offers: readonly Offer[]): string {
  return JSON.stringify(sortStoreOffers(offers));
}

function presentSummary(present: Present | undefined, assets: readonly Asset[], t: (key: string, values?: Record<string, string | number>) => string): string {
  if (!present || !present.grants.length) return "";
  return present.grants
    .map((g) => {
      const name =
        assets.find((a) => a.type === g.assetType && a.code === g.assetCode)?.name ?? g.assetCode;
      return `${name} × ${g.amount}`;
    })
    .join(" · ");
}

function presentWarning(present: Present | undefined, t: (key: string) => string): string | null {
  if (!present) return t("关联礼物不存在");
  if (present.status === "archived") return t("原礼物已归档，玩家不可见");
  if (present.expiresAt && Date.parse(present.expiresAt) <= Date.now()) return t("原礼物已过期，玩家不可见");
  if (present.activeAt && Date.parse(present.activeAt) > Date.now()) return t("原礼物未生效，暂不对玩家展示");
  return null;
}

function validPaymentQrLink(link: string): boolean {
  try {
    return ["http:", "https:", "wxp:", "weixin:", "alipay:", "alipays:"].includes(new URL(link).protocol)
      && link.length <= 2048 && new TextEncoder().encode(link).length <= 2048;
  } catch {
    return false;
  }
}

/** A setting of the store that is edited on its own: what it is, what it does and how it stands. */
function StoreSetting({ icon: Icon, title, description, status, warn = false, action, onOpen }: {
  icon: typeof QrCode; title: string; description: string; status: string; warn?: boolean; action: string; onOpen: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-5">
      <div className="flex min-w-0 flex-1 basis-60 items-start gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-ink/[0.05] text-ink/60" aria-hidden="true"><Icon size={16} /></span>
        <div className="min-w-0 space-y-0.5">
          <h4 className="text-sm font-semibold text-ink">{t(title)}</h4>
          <p className="text-xs leading-relaxed text-ink/55">{t(description)}</p>
          <p className={`text-xs font-medium ${warn ? "text-coral" : "text-ink/70"}`} role={warn ? "alert" : undefined}>{status}</p>
        </div>
      </div>
      <button type="button" className={compactBtn} onClick={onOpen}>{t(action)}</button>
    </div>
  );
}

/** The shop's receiving codes: read from pictures in the browser, or typed in as links. */
function PaymentQrFields({ links, disabled, onChange }: { links: string[]; disabled: boolean; onChange: (links: string[]) => void }) {
  const { t } = useI18n();
  const [error, setError] = useState("");
  const change = (next: string[]) => {
    setError("");
    onChange(next);
  };
  return (
    <fieldset disabled={disabled} className="grid gap-2">
      <p className="text-xs text-ink/55">{t("上传收款码图片以提取链接，也可直接填写链接。仅保存链接，不保存原图；最多 4 个。")}</p>
      {links.map((link, index) => <div key={index} className="flex items-center gap-2">
        <input className={input} value={link} maxLength={2048} aria-label={`${t("收款码链接")} ${index + 1}`} onChange={event => change(links.map((value, i) => i === index ? event.target.value : value))} />
        <button type="button" className={buttonQuiet} aria-label={t("移除")} onClick={() => change(links.filter((_, i) => i !== index))}><X size={16} /></button>
      </div>)}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonQuiet} disabled={links.length >= 4} onClick={() => change([...links, ""])}>{t("添加收款码链接")}</button>
        <label className={`${buttonQuiet} cursor-pointer`}>{t("上传收款码图片")}
          <input type="file" accept="image/png,image/jpeg,image/webp" multiple className="sr-only" onChange={async event => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (!files.length) return;
            try {
              const combined = [...new Set([...links.filter(Boolean), ...await readPaymentQrLinks(files)])];
              if (combined.length > 4) { setError(t("请提供最多 4 个有效的收款码链接")); return; }
              change(combined);
            } catch { setError(t("未能识别有效收款码链接，请更换清晰图片或直接填写链接。")); }
          }} />
        </label>
      </div>
      {error && <p role="alert" className="text-sm text-coral">{error}</p>}
      <div className="flex flex-wrap justify-center gap-4">{links.filter(link => link && new TextEncoder().encode(link).length <= 2048).map((link, index) => <QRCodeSVG key={index} value={link} size={144} marginSize={4} />)}</div>
    </fieldset>
  );
}

export function GiftStoreEditor({
  presents,
  assets = [],
  onOpenGifts,
}: {
  presents: Present[];
  assets?: Asset[];
  onOpenGifts?: () => void;
}) {
  const { t } = useI18n();
  const resource = useResource<{ offers: ApiOffer[]; proofVerificationEnabled?: boolean; modelConfigured?: boolean; purchaseChannels?: PurchaseChannel[]; paymentQrLinks?: string[] }>("gift-store");
  const request = useStaffApi();
  const { can, owner } = useMerchant();
  const canWrite = can("assets.manage");

  const [settingsPanel, setSettingsPanel] = useState<"channels" | "codes" | null>(null);
  const [paymentQrLinks, setPaymentQrLinks] = useState<string[]>([]);
  const [savedPaymentQrLinks, setSavedPaymentQrLinks] = useState<string[]>([]);
  const [proofVerificationEnabled, setProofVerificationEnabled] = useState(false);
  const [savedVerification, setSavedVerification] = useState(false);
  const [purchaseChannels, setPurchaseChannels] = useState<PurchaseChannel[]>([]);
  const [savedChannels, setSavedChannels] = useState<PurchaseChannel[]>([]);
  const [savedSnapshot, setSavedSnapshot] = useState<Offer[]>([]);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [sectionFilter, setSectionFilter] = useState<string>("__all__");
  const [statusFilter, setStatusFilter] = useState<"all" | "enabled" | "disabled">("all");
  const [editing, setEditing] = useState<{ mode: "add" | "edit"; offer: Offer } | null>(null);
  const [viewing, setViewing] = useState<Offer | null>(null);
  const [feedback, setFeedback] = useState<{ level: "success" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!resource.data) return;
    const normalized = normalizeOffers(resource.data.offers);
    setSavedSnapshot(normalized);
    setOffers(normalized);
    setProofVerificationEnabled(resource.data.proofVerificationEnabled ?? false);
    setSavedVerification(resource.data.proofVerificationEnabled ?? false);
    setPurchaseChannels(resource.data.purchaseChannels ?? []);
    setSavedChannels(resource.data.purchaseChannels ?? []);
    setPaymentQrLinks(resource.data.paymentQrLinks ?? []);
    setSavedPaymentQrLinks(resource.data.paymentQrLinks ?? []);
  }, [resource.data]);

  const presentById = useMemo(
    () => new Map(presents.map((p) => [p.id, p])),
    [presents],
  );

  const sortedOffers = useMemo(() => sortStoreOffers(offers), [offers]);
  const dirty = useMemo(
    () => Boolean(resource.data) && serializeOffers(offers) !== serializeOffers(savedSnapshot),
    [offers, resource.data, savedSnapshot],
  );

  const activePresents = useMemo(
    () => presents.filter((p) => p.status !== "archived"),
    [presents],
  );

  const availableToAdd = useMemo(
    () => activePresents.filter((p) => !offers.some((o) => o.presentId === p.id)),
    [activePresents, offers],
  );

  const existingSections = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const offer of sortedOffers) {
      const name = offer.section.trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        list.push(name);
      }
    }
    return list;
  }, [sortedOffers]);

  const hasUnassignedSection = useMemo(
    () => sortedOffers.some((o) => !o.section.trim()),
    [sortedOffers],
  );

  useEffect(() => {
    if (sectionFilter === "__all__") return;
    if (sectionFilter === "" && !hasUnassignedSection) setSectionFilter("__all__");
    else if (sectionFilter !== "" && !existingSections.includes(sectionFilter)) {
      setSectionFilter("__all__");
    }
  }, [existingSections, hasUnassignedSection, sectionFilter]);

  const filteredOffers = useMemo(
    () =>
      sortedOffers.filter((offer) => {
        if (sectionFilter !== "__all__" && offer.section.trim() !== sectionFilter) return false;
        if (statusFilter === "enabled" && !offer.enabled) return false;
        if (statusFilter === "disabled" && offer.enabled) return false;
        return true;
      }),
    [sectionFilter, sortedOffers, statusFilter],
  );

  const groupedOffers = useMemo(
    () => groupOffersBySection(filteredOffers),
    [filteredOffers],
  );

  const enabledCount = useMemo(
    () => sortedOffers.filter((o) => o.enabled).length,
    [sortedOffers],
  );
  const disabledCount = sortedOffers.length - enabledCount;
  const sectionCount = existingSections.length + (hasUnassignedSection && sortedOffers.length > 0 ? 1 : 0);

  function openAddModal() {
    const first = availableToAdd[0];
    if (!first) return;
    const defaultSection = sectionFilter !== "__all__" ? sectionFilter : (existingSections[0] ?? "");
    const maxOrder = sortedOffers.reduce((acc, o) => Math.max(acc, o.sortOrder), -10);
    const nextOrder = Math.min(MAX_GIFT_STORE_SORT_ORDER, sortedOffers.length ? maxOrder + 10 : 0);
    setFeedback(null);
    setEditing({
      mode: "add",
      offer: {
        presentId: first.id,
        enabled: true,
        price: 1000,
        section: defaultSection,
        sortOrder: nextOrder,
      },
    });
  }

  function applyEditedOffer(next: Offer, mode: "add" | "edit") {
    setFeedback(null);
    setOffers((old) =>
      sortStoreOffers(
        mode === "add"
          ? [...old, next]
          : old.map((item) => (item.presentId === next.presentId ? next : item)),
      ),
    );
    setEditing(null);
  }

  function toggleEnabled(presentId: string, enabled: boolean) {
    setFeedback(null);
    setOffers((old) =>
      old.map((item) => (item.presentId === presentId ? { ...item, enabled } : item)),
    );
  }

  function removeOffer(presentId: string) {
    setFeedback(null);
    setOffers((old) => old.filter((item) => item.presentId !== presentId));
  }

  function nudgeOrder(presentId: string, direction: -1 | 1) {
    setFeedback(null);
    setOffers((old) => moveOfferInSection(old, presentId, direction));
  }

  function resetDraft() {
    setOffers(savedSnapshot);
    setFeedback(null);
  }

  async function saveStore() {
    if (busy || !resource.data) return;
    if (sortedOffers.length > MAX_GIFT_STORE_OFFERS) {
      setFeedback({
        level: "error",
        text: t("商店最多上架 {max} 件商品", { max: MAX_GIFT_STORE_OFFERS }),
      });
      return;
    }
    for (const offer of sortedOffers) {
      const name = presentById.get(offer.presentId)?.name ?? offer.presentId;
      if (!Number.isInteger(offer.price) || offer.price < 1) {
        setFeedback({ level: "error", text: t("「{name}」的售价无效，请点击编辑修正", { name }) });
        return;
      }
      if (!Number.isInteger(offer.sortOrder) || offer.sortOrder < 0 || offer.sortOrder > MAX_GIFT_STORE_SORT_ORDER) {
        setFeedback({ level: "error", text: t("「{name}」的排序超出 0–10000 范围", { name }) });
        return;
      }
    }
    setBusy(true);
    setFeedback(null);
    try {
      const payload = sortedOffers.map((o) => ({
        presentId: o.presentId,
        enabled: o.enabled,
        price: o.price,
        section: o.section.trim(),
        sortOrder: o.sortOrder,
      }));
      await request("gift-store", "POST", { offers: payload });
      setSavedSnapshot(payload);
      setOffers(payload);
      setFeedback({ level: "success", text: t("商店配置已保存") });
    } catch (error) {
      setFeedback({
        level: "error",
        text: error instanceof Error ? staffMessage(error) : t("保存失败，请重试"),
      });
    } finally {
      setBusy(false);
    }
  }

  if (!resource.data) {
    return <State error={resource.error} />;
  }

  const canAddMore =
    canWrite && availableToAdd.length > 0 && sortedOffers.length < MAX_GIFT_STORE_OFFERS;

  return (
    <section className="grid items-start gap-5 lg:grid-cols-2" aria-label={t("自助商店")}>
      <div className="min-w-0 space-y-4">
      {/* Overview + primary actions */}
      <div className="grid gap-4 rounded-2xl border border-ink/10 bg-panel p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <span
                className="grid size-8 shrink-0 place-items-center rounded-xl bg-mint/10 text-mint"
                aria-hidden="true"
              >
                <Store size={17} />
              </span>
              <h3 className="text-base font-semibold text-ink">{t("自助商店")}</h3>
              {dirty && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/12 px-2.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-400">
                  <span className="size-1.5 rounded-full bg-amber-500" aria-hidden="true" />
                  {t("有未保存更改")}
                </span>
              )}
            </div>
            <p className="text-sm leading-relaxed text-ink/60">
              {t("独立于礼物定义管理上架商品、售价与展示分区。启用智能审核后，凭证审核通过才会发放。")}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
          {canWrite && (
            <div className="flex flex-wrap items-center gap-2">
              {dirty && (
                <button
                  type="button"
                  className={buttonQuiet}
                  disabled={busy}
                  onClick={resetDraft}
                >
                  <RotateCcw size={15} />
                  {t("放弃更改")}
                </button>
              )}
              <button
                type="button"
                className={dirty ? button : primary}
                disabled={busy || !canAddMore}
                title={
                  sortedOffers.length >= MAX_GIFT_STORE_OFFERS
                    ? t("最多添加 100 件商品")
                    : !availableToAdd.length
                      ? t("所有可用礼物均已在商店中")
                      : undefined
                }
                onClick={openAddModal}
              >
                <Plus size={16} />
                {t("添加商品")}
              </button>
              <button
                type="button"
                className={dirty ? primary : button}
                disabled={busy || !dirty}
                onClick={saveStore}
              >
                <Save size={15} />
                {t(busy ? "保存中…" : "保存商店")}
              </button>
            </div>
          )}
          </div>
        </div>

        {/* Summary stats + quick filters */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ink/10 pt-3.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2.5 py-1 font-medium text-[#23815d] dark:text-emerald-400 tabular-nums">
              <span className="size-1.5 rounded-full bg-[#23815d] dark:bg-emerald-400" aria-hidden="true" />
              {t("已上架 {count}", { count: enabledCount })}
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-ink/[0.05] px-2.5 py-1 font-medium text-ink/65 tabular-nums">
              <span className="size-1.5 rounded-full bg-ink/35" aria-hidden="true" />
              {t("未上架 {count}", { count: disabledCount })}
            </span>
            {sectionCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-ink/[0.04] px-2.5 py-1 text-ink/60 tabular-nums">
                <Layers size={12} aria-hidden="true" />
                {t("{count} 个分区", { count: sectionCount })}
              </span>
            )}
          </div>

          {sortedOffers.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <div
                className="inline-flex rounded-xl bg-ink/[0.05] p-0.5"
                role="group"
                aria-label={t("筛选上架状态")}
              >
                {(
                  [
                    ["all", "全部"],
                    ["enabled", "已上架"],
                    ["disabled", "未上架"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={statusFilter === value}
                    onClick={() => setStatusFilter(value)}
                    className={`focus-ring rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                      statusFilter === value
                        ? "bg-panel text-ink shadow-sm"
                        : "text-ink/60 hover:text-ink"
                    }`}
                  >
                    {t(label)}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Section chips when multiple sections exist */}
        {existingSections.length > 0 && (existingSections.length > 1 || hasUnassignedSection) && (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("按分区筛选")}>
            <button
              type="button"
              aria-pressed={sectionFilter === "__all__"}
              onClick={() => setSectionFilter("__all__")}
              className={`focus-ring rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                sectionFilter === "__all__"
                  ? "border-mint/40 bg-mint/10 text-mint"
                  : "border-ink/10 text-ink/65 hover:border-ink/25 hover:text-ink"
              }`}
            >
              {t("全部分区")} ({sortedOffers.length})
            </button>
            {existingSections.map((sec) => {
              const count = sortedOffers.filter((o) => o.section.trim() === sec).length;
              return (
                <button
                  key={sec}
                  type="button"
                  aria-pressed={sectionFilter === sec}
                  onClick={() => setSectionFilter(sec)}
                  className={`focus-ring rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                    sectionFilter === sec
                      ? "border-mint/40 bg-mint/10 text-mint"
                      : "border-ink/10 text-ink/65 hover:border-ink/25 hover:text-ink"
                  }`}
                >
                  {sec} ({count})
                </button>
              );
            })}
            {hasUnassignedSection && (
              <button
                type="button"
                aria-pressed={sectionFilter === ""}
                onClick={() => setSectionFilter("")}
                className={`focus-ring rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  sectionFilter === ""
                    ? "border-mint/40 bg-mint/10 text-mint"
                    : "border-ink/10 text-ink/65 hover:border-ink/25 hover:text-ink"
                }`}
              >
                {t("默认展示区")} ({sortedOffers.filter((o) => !o.section.trim()).length})
              </button>
            )}
          </div>
        )}
      </div>

      {/* What the player's recharge screen uses besides the items: each says what it is for. */}
      <div className="divide-y divide-ink/10 overflow-hidden rounded-2xl border border-ink/10 bg-panel">
        <StoreSetting
          icon={QrCode}
          title="收款码"
          description="自助购买的付款页展示给玩家扫码付款，全店通用。"
          status={savedPaymentQrLinks.length ? t("已配置 {count} 个", { count: savedPaymentQrLinks.length })
            : t(enabledCount ? "未配置，玩家暂时无法自助购买" : "未配置")}
          warn={enabledCount > 0 && !savedPaymentQrLinks.length}
          action={canWrite ? "设置收款码" : "查看收款码"}
          onOpen={() => setSettingsPanel("codes")}
        />
        <StoreSetting
          icon={Link2}
          title="兑换码购买链接"
          description="如果你在网店等别处出售兑换码，把链接填在这里。玩家充值页的兑换码下方会显示「购买兑换码」，点开跳转到这些链接。"
          status={savedChannels.length ? t("已添加 {count} 个链接", { count: savedChannels.length }) : t("未添加，玩家端不显示")}
          action={canWrite ? "编辑链接" : "查看链接"}
          onOpen={() => setSettingsPanel("channels")}
        />
      </div>

      {/* Feedback banner */}
      {feedback && (
        <div
          role={feedback.level === "error" ? "alert" : "status"}
          className={`flex items-center gap-2.5 rounded-xl border px-4 py-3 text-sm font-medium ${
            feedback.level === "success"
              ? "border-emerald-500/25 bg-emerald-500/10 text-[#23815d] dark:text-emerald-400"
              : "border-coral/25 bg-coral/10 text-coral"
          }`}
        >
          {feedback.level === "success" ? (
            <Check size={16} className="shrink-0" aria-hidden="true" />
          ) : (
            <AlertCircle size={16} className="shrink-0" aria-hidden="true" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Empty states */}
      {!sortedOffers.length ? (
        !activePresents.length ? (
          <div className="rounded-2xl border border-dashed border-ink/20 px-6 py-9 text-center">
            <Gift size={28} className="mx-auto mb-3 text-ink/35" aria-hidden="true" />
            <p className="font-medium">{t("还没有可上架的礼物")}</p>
            <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-ink/55">
              {t("自助商店的商品引用已创建的礼物，请先在「礼物」页签创建礼物内容。")}
            </p>
            {canWrite && onOpenGifts && (
              <button type="button" className={`${primary} mt-5`} onClick={onOpenGifts}>
                <Plus size={16} />
                {t("前往创建礼物")}
              </button>
            )}
          </div>
        ) : (
          <div className="rounded-2xl border border-dashed border-ink/20 px-6 py-9 text-center">
            <Store size={28} className="mx-auto mb-3 text-ink/35" aria-hidden="true" />
            <p className="font-medium">{t("自助商店还没有商品")}</p>
            <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-ink/55">
              {t("从已有礼物中挑选要开放自助购买的项目，分别设置售价与展示分区。")}
            </p>
            {canWrite && canAddMore && (
              <button type="button" className={`${primary} mt-5`} onClick={openAddModal}>
                <Plus size={16} />
                {t("添加第一个商品")}
              </button>
            )}
          </div>
        )
      ) : !groupedOffers.length ? (
        <div className="rounded-2xl border border-dashed border-ink/20 px-6 py-10 text-center">
          <p className="text-sm font-medium text-ink/70">{t("当前筛选条件下没有商品")}</p>
          <button
            type="button"
            className={`${button} mt-3`}
            onClick={() => {
              setSectionFilter("__all__");
              setStatusFilter("all");
            }}
          >
            {t("重置筛选")}
          </button>
        </div>
      ) : (
        /* Grouped shelf sections */
        <div className="grid gap-5">
          {groupedOffers.map((group, groupIndex) => (
            <div key={group.section || "__default__"} className="grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                <div className="flex items-center gap-2 text-sm font-semibold text-ink/80">
                  <Layers size={14} className="text-mint" aria-hidden="true" />
                  <span>{group.section || t("默认展示区")}</span>
                  <span className="rounded-full bg-ink/[0.06] px-2 py-0.5 text-xs font-medium text-ink/55 tabular-nums">
                    {group.items.length}
                  </span>
                </div>
                {groupIndex === 0 && (
                  <span className="text-xs text-ink/45">
                    {t("排序数字越小越靠前")}
                  </span>
                )}
              </div>

              <div className="overflow-hidden rounded-2xl border border-ink/10 bg-panel divide-y divide-ink/10">
                {group.items.map((offer, idx) => {
                  const present = presentById.get(offer.presentId);
                  const giftName = present?.name ?? offer.presentId;
                  const grantsText = presentSummary(present, assets, t);
                  const warning = presentWarning(present, t);
                  const canMoveUp = statusFilter === "all" && idx > 0;
                  const canMoveDown = statusFilter === "all" && idx < group.items.length - 1;

                  return (
                    <div
                      key={offer.presentId}
                      className={`grid gap-3 px-4 py-3.5 transition-colors hover:bg-ink/[0.015] md:grid-cols-[auto_minmax(0,1fr)_auto_auto_auto] md:items-center md:gap-4 ${
                        !offer.enabled ? "bg-ink/[0.015]" : ""
                      }`}
                    >
                      {/* Sort order + quick reorder */}
                      <div className={`flex items-center gap-1.5 ${canWrite ? "md:w-[6.75rem]" : "md:w-12"}`}>
                        <span
                          className="inline-flex min-w-[2.5rem] items-center justify-center rounded-lg bg-ink/[0.05] px-2 py-1 text-xs font-semibold text-ink/65 tabular-nums"
                          title={t("排序值")}
                        >
                          #{offer.sortOrder}
                        </span>
                        {canWrite && statusFilter === "all" && group.items.length > 1 && (
                          <div className="inline-flex items-center gap-0.5">
                            <button
                              type="button"
                              className="focus-ring grid size-7 place-items-center rounded-lg text-ink/50 transition-colors hover:bg-ink/[0.06] hover:text-ink disabled:opacity-30"
                              disabled={busy || !canMoveUp}
                              aria-label={t("上移 {name}", { name: giftName })}
                              title={t("上移")}
                              onClick={() => nudgeOrder(offer.presentId, -1)}
                            >
                              <ArrowUp size={14} />
                            </button>
                            <button
                              type="button"
                              className="focus-ring grid size-7 place-items-center rounded-lg text-ink/50 transition-colors hover:bg-ink/[0.06] hover:text-ink disabled:opacity-30"
                              disabled={busy || !canMoveDown}
                              aria-label={t("下移 {name}", { name: giftName })}
                              title={t("下移")}
                              onClick={() => nudgeOrder(offer.presentId, 1)}
                            >
                              <ArrowDown size={14} />
                            </button>
                          </div>
                        )}
                      </div>

                      {/* Gift name and contents */}
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`font-medium ${offer.enabled ? "text-ink" : "text-ink/60"}`}>
                            {giftName}
                          </span>
                          {present?.oncePerPlayer && (
                            <span className="rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11px] font-medium text-ink/60">
                              {t("每人限一次")}
                            </span>
                          )}
                          {warning && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-coral/10 px-2 py-0.5 text-[11px] font-medium text-coral">
                              <AlertCircle size={11} aria-hidden="true" />
                              {warning}
                            </span>
                          )}
                        </div>
                        {grantsText && (
                          <p className="text-xs text-ink/60">
                            {t("包含：{items}", { items: grantsText })}
                          </p>
                        )}
                      </div>

                      {/* Price in yuan */}
                      <div className="flex items-baseline justify-between gap-2 md:block md:text-right">
                        <span className="text-xs text-ink/50 md:hidden">{t("售价")}</span>
                        <span className="text-base font-semibold tracking-tight text-ink tabular-nums">
                          {formatCents(offer.price)}
                        </span>
                      </div>

                      {/* Shelf status switch */}
                      <div className="flex items-center justify-between gap-2 md:justify-end">
                        <span className="text-xs text-ink/50 md:hidden">{t("上架状态")}</span>
                        {canWrite ? (
                          <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                            <input
                              type="checkbox"
                              role="switch"
                              className="peer sr-only"
                              checked={offer.enabled}
                              disabled={busy}
                              aria-label={t("上架 {name}", { name: giftName })}
                              onChange={(e) => toggleEnabled(offer.presentId, e.target.checked)}
                            />
                            <span
                              aria-hidden="true"
                              className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                                offer.enabled ? "bg-mint" : "bg-ink/20"
                              } after:absolute after:left-0.5 after:top-0.5 after:size-4 after:rounded-full after:bg-white after:transition-transform ${
                                offer.enabled ? "after:translate-x-4" : ""
                              } peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-mint`}
                            />
                            <span
                              className={`min-w-[3rem] font-medium ${
                                offer.enabled
                                  ? "text-[#23815d] dark:text-emerald-400"
                                  : "text-ink/50"
                              }`}
                            >
                              {t(offer.enabled ? "已上架" : "已下架")}
                            </span>
                          </label>
                        ) : (
                          <span
                            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                              offer.enabled
                                ? "bg-emerald-500/10 text-[#23815d] dark:text-emerald-400"
                                : "bg-ink/[0.06] text-ink/50"
                            }`}
                          >
                            <span
                              className={`size-1.5 rounded-full ${
                                offer.enabled ? "bg-[#23815d] dark:bg-emerald-400" : "bg-ink/35"
                              }`}
                              aria-hidden="true"
                            />
                            {t(offer.enabled ? "已上架" : "已下架")}
                          </span>
                        )}
                      </div>

                      {/* Row actions */}
                      <div className="flex items-center justify-end gap-1.5 border-t border-ink/5 pt-2.5 md:border-t-0 md:pt-0">
                        {canWrite ? (
                          <>
                            <button
                              type="button"
                              className={compactBtn}
                              disabled={busy}
                              onClick={() => setEditing({ mode: "edit", offer })}
                            >
                              <Pencil size={13} />
                              {t("编辑")}
                            </button>
                            <button
                              type="button"
                              className={`${buttonQuiet} min-h-9 px-2.5 text-xs !text-coral hover:bg-coral/10`}
                              disabled={busy}
                              aria-label={t("移出 {name}", { name: giftName })}
                              onClick={() => removeOffer(offer.presentId)}
                            >
                              <Trash2 size={14} />
                              {t("移出")}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className={compactBtn}
                            onClick={() => setViewing(offer)}
                          >
                            {t("详情")}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {settingsPanel === "codes" && (
        <Modal title="收款码" wide close={() => { setPaymentQrLinks(savedPaymentQrLinks); setSettingsPanel(null); }}>
          <p className="mb-5 text-sm text-ink/55">{t("全店通用。玩家按购物车合计付款，请使用不带固定金额的收款码")}</p>
          <ActionForm label="保存收款码" submitDisabled={!canWrite || JSON.stringify(paymentQrLinks) === JSON.stringify(savedPaymentQrLinks)} done={() => { setSettingsPanel(null); }} submit={async () => {
            const links = [...new Set(paymentQrLinks.map(link => link.trim()).filter(Boolean))];
            if (links.length > 4 || links.some(link => !validPaymentQrLink(link))) throw new Error(t("请提供最多 4 个有效的收款码链接"));
            await request("gift-store", "POST", { paymentQrLinks: links });
            setPaymentQrLinks(links);
            setSavedPaymentQrLinks(links);
          }}>
            <PaymentQrFields links={paymentQrLinks} disabled={!canWrite} onChange={setPaymentQrLinks} />
          </ActionForm>
        </Modal>
      )}
      {settingsPanel === "channels" && (
        <Modal title="兑换码购买链接" wide close={() => setSettingsPanel(null)}>
          <p className="mb-5 text-sm text-ink/55">{t("玩家在充值页的兑换码下方看到「购买兑换码」，按添加顺序列出这些链接，点开在浏览器中打开。")}</p>
          <ActionForm label="保存链接" submitDisabled={!canWrite || JSON.stringify(purchaseChannels) === JSON.stringify(savedChannels)} done={() => { setSavedChannels(purchaseChannels); setSettingsPanel(null); }} submit={async () => {
            if (purchaseChannels.some(channel => { try { return !channel.label.trim() || !/^https?:$/.test(new URL(channel.url).protocol); } catch { return true; } })) throw new Error(t("请填写链接名称及有效的 HTTP/HTTPS 链接"));
            await request("gift-store", "POST", { purchaseChannels });
          }}>
            {purchaseChannels.map((channel, index) => <fieldset key={index} disabled={!canWrite} className="flex flex-wrap gap-2">
              <input className={`${input} sm:!w-40`} aria-label={t("链接名称")} placeholder={t("链接名称，如：淘宝店")} maxLength={80} value={channel.label} onChange={e => setPurchaseChannels(old => old.map((v,i) => i === index ? {...v,label:e.target.value} : v))} />
              <input className={`${input} min-w-0 flex-1 !w-auto`} aria-label={t("链接地址")} placeholder="https://" maxLength={2000} value={channel.url} onChange={e => setPurchaseChannels(old => old.map((v,i) => i === index ? {...v,url:e.target.value} : v))} />
              {canWrite && <button type="button" className={buttonQuiet} aria-label={t("移除链接")} onClick={() => setPurchaseChannels(old => old.filter((_,i) => i !== index))}><Trash2 size={16} /></button>}
            </fieldset>)}
            {canWrite && <button type="button" className={`${button} justify-self-start`} disabled={purchaseChannels.length >= 20} onClick={() => setPurchaseChannels(old => [...old,{label:"",url:""}])}><Plus size={16} />{t("添加链接")}</button>}
          </ActionForm>
        </Modal>
      )}
      {/* Sticky save reminder bar when there are unsaved changes */}
      {canWrite && dirty && (
        <div className="sticky bottom-3 z-10 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-mint/30 bg-panel/95 px-4 py-3 shadow-soft backdrop-blur-md">
          <div className="flex items-center gap-2 text-sm">
            <span className="size-2 rounded-full bg-amber-500" aria-hidden="true" />
            <span className="font-medium text-ink">{t("商店列表有未保存更改")}</span>
            <span className="hidden text-xs text-ink/55 sm:inline">
              {t("保存后立即同步到玩家自助商店")}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={compactBtn}
              disabled={busy}
              onClick={resetDraft}
            >
              {t("放弃更改")}
            </button>
            <button
              type="button"
              className={`${primary} !min-h-9 !px-4 !py-1.5 !text-sm`}
              disabled={busy}
              onClick={saveStore}
            >
              <Save size={14} />
              {t(busy ? "保存中…" : "保存商店")}
            </button>
          </div>
        </div>
      )}

      </div>
      <aside className="min-w-0" aria-label={t("支付审核设置")}>
        {owner ? <ReceiptProofSettings /> : (
          <section className="rounded-xl border border-ink/10 bg-panel p-5">
            <h3 className="mb-4 font-semibold">{t("支付审核设置")}</h3>
            <ActionForm label="保存审核设置" submitDisabled={!canWrite || proofVerificationEnabled === savedVerification} done={() => { setSavedVerification(proofVerificationEnabled); }} submit={() => request("gift-store", "POST", { proofVerificationEnabled })}>
              <p className="max-w-prose text-sm text-ink/55">{t("支付凭证通过审核后自动发放商品，未通过时引导玩家重新上传或联系店员。")}</p>
              <label className="flex items-center gap-3 text-sm"><input type="checkbox" disabled={!canWrite || (!resource.data.modelConfigured && !proofVerificationEnabled)} checked={proofVerificationEnabled} onChange={e => setProofVerificationEnabled(e.target.checked)} />{t("启用模型审核")}</label>
              <p className="text-sm text-ink/55">{t("收款方规则和识别测试由店主维护。")}</p>
            </ActionForm>
          </section>
        )}
      </aside>

      {/* Add / Edit offer modal */}
      {editing && (
        <OfferEditorModal
          mode={editing.mode}
          initial={editing.offer}
          availablePresents={availableToAdd}
          presentById={presentById}
          assets={assets}
          existingSections={existingSections}
          onClose={() => setEditing(null)}
          onConfirm={(next) => applyEditedOffer(next, editing.mode)}
        />
      )}

      {/* Read-only details modal for staff without write permission */}
      {viewing && (
        <Modal title="商品详情" close={() => setViewing(null)}>
          <dl className="grid gap-3 text-sm">
            <div className="flex items-baseline justify-between gap-4 border-b border-ink/10 pb-2.5">
              <dt className="text-ink/55">{t("关联礼物")}</dt>
              <dd className="font-medium text-ink">
                {presentById.get(viewing.presentId)?.name ?? viewing.presentId}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 border-b border-ink/10 pb-2.5">
              <dt className="text-ink/55">{t("售价")}</dt>
              <dd className="font-semibold text-ink tabular-nums">{formatCents(viewing.price)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 border-b border-ink/10 pb-2.5">
              <dt className="text-ink/55">{t("展示分区")}</dt>
              <dd className="text-ink">{viewing.section.trim() || t("默认展示区")}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 border-b border-ink/10 pb-2.5">
              <dt className="text-ink/55">{t("排序")}</dt>
              <dd className="text-ink tabular-nums">#{viewing.sortOrder}</dd>
            </div>
          </dl>
        </Modal>
      )}
    </section>
  );
}

function OfferEditorModal({
  mode,
  initial,
  availablePresents,
  presentById,
  assets,
  existingSections,
  onClose,
  onConfirm,
}: {
  mode: "add" | "edit";
  initial: Offer;
  availablePresents: Present[];
  presentById: Map<string, Present>;
  assets: Asset[];
  existingSections: string[];
  onClose: () => void;
  onConfirm: (offer: Offer) => void;
}) {
  const { t } = useI18n();
  const [presentId, setPresentId] = useState(initial.presentId);
  const [priceYuan, setPriceYuan] = useState(() => centsToYuanInput(initial.price));
  const [section, setSection] = useState(initial.section);
  const [sortOrder, setSortOrder] = useState(initial.sortOrder);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [error, setError] = useState("");

  const selectedPresent = presentById.get(presentId);
  const parsedCents = parseYuanToCents(priceYuan);
  const grantsPreview = presentSummary(selectedPresent, assets, t);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!presentId) {
      setError(t("请选择要上架的礼物"));
      return;
    }
    if (parsedCents === null) {
      setError(t("请输入有效售价（¥0.01 – ¥1,000,000.00，最多两位小数）"));
      return;
    }
    if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > MAX_GIFT_STORE_SORT_ORDER) {
      setError(t("排序需为 0 到 10000 的整数"));
      return;
    }
    if (section.trim().length > 100) {
      setError(t("展示分区最多 100 个字符"));
      return;
    }
    onConfirm({
      presentId,
      enabled,
      price: parsedCents,
      section: section.trim(),
      sortOrder,
    });
  }

  return (
    <Modal
      title={mode === "add" ? "添加商店商品" : "编辑商店商品"}
      close={onClose}
      wide
    >
      <form onSubmit={submit} className="grid gap-4" noValidate>
        {mode === "add" ? (
          <Field label="选择礼物">
            <select
              className={input}
              value={presentId}
              onChange={(e) => {
                setPresentId(e.target.value);
                setError("");
              }}
            >
              {availablePresents.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <div className="flex items-start justify-between gap-3 rounded-xl border border-ink/10 bg-ink/[0.025] px-3.5 py-3">
            <div className="min-w-0 space-y-1">
              <p className="text-xs text-ink/50">{t("关联礼物")}</p>
              <p className="font-semibold text-ink">{selectedPresent?.name ?? presentId}</p>
              {grantsPreview && <p className="text-xs text-ink/60">{grantsPreview}</p>}
            </div>
            {selectedPresent && (
              <span className="shrink-0 rounded-full bg-ink/[0.06] px-2.5 py-0.5 text-xs font-medium text-ink/65">
                {availabilityLabel(selectedPresent, t)}
              </span>
            )}
          </div>
        )}

        {mode === "add" && selectedPresent && grantsPreview && (
          <p className="-mt-2 rounded-lg bg-ink/[0.03] px-3 py-2 text-xs text-ink/60">
            {t("礼物内容：{items}", { items: grantsPreview })}
            {selectedPresent.oncePerPlayer ? ` · ${t("每位玩家仅限一次")}` : ""}
          </p>
        )}

        {/* Price (yuan) + sort order side by side */}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1">
            <Field label="售价" unit="元">
              <input
                className={`${input} tabular-nums`}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                placeholder="50.00"
                value={priceYuan}
                onChange={(e) => {
                  const next = e.target.value;
                  if (!isValidYuanDraft(next)) return;
                  setPriceYuan(next);
                  setError("");
                }}
              />
            </Field>
            <p className="text-xs text-ink/50 tabular-nums">
              {parsedCents !== null
                ? t("玩家展示为 {price}", { price: formatCents(parsedCents) })
                : t("最低 ¥0.01，最多两位小数")}
            </p>
          </div>

          <div className="grid gap-1">
            <Field label="排序">
              <NumberInput
                className={`${input} tabular-nums`}
                integer
                value={sortOrder}
                onChange={(next) => {
                  setSortOrder(Math.max(0, Math.min(MAX_GIFT_STORE_SORT_ORDER, next)));
                  setError("");
                }}
              />
            </Field>
            <p className="text-xs text-ink/50">{t("0–10000，数字越小越靠前")}</p>
          </div>
        </div>

        {/* Section input + existing section quick chips */}
        <div className="grid gap-2">
          <Field label="展示分区">
            <input
              className={input}
              maxLength={100}
              placeholder={t("例如：余额充值、特惠礼券（留空归入默认展示区）")}
              value={section}
              onChange={(e) => {
                setSection(e.target.value);
                setError("");
              }}
            />
          </Field>
          {existingSections.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-ink/45">{t("已有分区：")}</span>
              {existingSections.map((sec) => (
                <button
                  key={sec}
                  type="button"
                  onClick={() => setSection(sec)}
                  className={`focus-ring rounded-full border px-2.5 py-0.5 transition-colors ${
                    section.trim() === sec
                      ? "border-mint/45 bg-mint/10 font-medium text-mint"
                      : "border-ink/15 text-ink/65 hover:border-ink/30 hover:text-ink"
                  }`}
                >
                  {sec}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Shelf toggle */}
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-ink/10 bg-ink/[0.02] px-3.5 py-3">
          <span className="min-w-0">
            <span className="block text-sm font-medium text-ink">{t("上架到自助商店")}</span>
            <span className="mt-0.5 block text-xs text-ink/55">
              {t(enabled ? "保存后玩家即可在自助商店看到并购买此礼物" : "暂不向玩家展示，仅保存在后台列表中")}
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="peer sr-only"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          <span
            aria-hidden="true"
            className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
              enabled ? "bg-mint" : "bg-ink/20"
            } after:absolute after:left-0.5 after:top-0.5 after:size-5 after:rounded-full after:bg-white after:transition-transform ${
              enabled ? "after:translate-x-5" : ""
            } peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-mint`}
          />
        </label>

        {error && (
          <p role="alert" className="flex items-center gap-2 text-sm text-coral">
            <AlertCircle size={15} className="shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </p>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-ink/10 pt-4">
          <button type="button" className={button} onClick={onClose}>
            {t("取消")}
          </button>
          <button type="submit" className={primary}>
            {t(mode === "add" ? "添加到列表" : "确认修改")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
