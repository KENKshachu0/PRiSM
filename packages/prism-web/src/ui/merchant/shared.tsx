import { collectIdentityNames, formatApiDateTime, type ShopPermission } from "@prism/core";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type InputHTMLAttributes,
  type ReactNode,
} from "react";
import { X } from "lucide-react";
import { api, playerOperation } from "../../api";
import { useI18n } from "../../i18n";
import { shopApi } from "../BillingPages";
import {
  formatNumericValue,
  isValidNumericDraft,
  parseNumericDraft,
} from "./number-input";
import { TourModalBanner, useRegisterTourModal } from "./tour-context";

export type MerchantContextValue = {
  shopCode: string;
  shopId: string;
  cashierEnabled: boolean;
  privacyModeEnabled: boolean;
  canWrite: boolean;
  owner: boolean;
  isOwner: boolean;
  permissions: ReadonlySet<ShopPermission>;
  can: (permission: ShopPermission) => boolean;
  canAny: (...permissions: ShopPermission[]) => boolean;
  timeZone: string;
};

const EMPTY_PERMISSIONS: ReadonlySet<ShopPermission> = new Set();

export const MerchantContext = createContext<MerchantContextValue>({
  shopCode: "",
  shopId: "",
  cashierEnabled: false,
  privacyModeEnabled: false,
  canWrite: false,
  owner: false,
  isOwner: false,
  permissions: EMPTY_PERMISSIONS,
  can: () => false,
  canAny: () => false,
  timeZone: "",
});
export const useMerchant = () => useContext(MerchantContext);
export const button =
  "focus-ring admin-btn-muted inline-flex whitespace-nowrap min-h-9 items-center justify-center gap-1.5 rounded-full border px-4 py-1.5 text-[13px] transition-colors disabled:opacity-40";
/** A borderless button for dense rows, where a full fill reads as a primary action. */
export const buttonQuiet =
  "focus-ring inline-flex whitespace-nowrap items-center gap-1.5 rounded-full border border-transparent px-3 py-1.5 text-[13px] text-[var(--admin-muted,rgb(var(--color-ink)/0.65))] transition-colors hover:bg-[var(--admin-surface-press,rgb(var(--color-ink)/0.06))] hover:text-[var(--admin-text,rgb(var(--color-ink)))] disabled:opacity-40";
export const primary =
  "focus-ring admin-btn-primary inline-flex whitespace-nowrap min-h-9 items-center justify-center gap-1.5 rounded-full border px-4 py-1.5 text-[13px] transition-colors disabled:opacity-40";
export const buttonSolid =
  "focus-ring admin-btn-solid inline-flex whitespace-nowrap min-h-9 items-center justify-center gap-1.5 rounded-full border px-4 py-1.5 text-[13px] transition-colors disabled:opacity-40";
export const buttonDanger =
  "focus-ring admin-btn-danger inline-flex whitespace-nowrap min-h-9 items-center justify-center gap-1.5 rounded-full border px-4 py-1.5 text-[13px] transition-colors disabled:opacity-40";
export const input =
  "focus-ring admin-input min-h-10 w-full px-3 py-2 text-[13.5px] font-normal disabled:opacity-55";
export const money = (value: number | null | undefined) =>
  value == null
    ? "—"
    : value.toLocaleString(undefined, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
export const date = (value: string | null | undefined) =>
  value ? formatApiDateTime(value) : "—";
export const segment = (value: string) => encodeURIComponent(value);
export function useStaffApi() {
  const { shopCode } = useMerchant();
  return useCallback(
    <T,>(path: string, method = "GET", body?: unknown): Promise<T> => {
      const write = method !== "GET";
      const result =
        method === "POST" && !path.endsWith("/preview")
          ? playerOperation<T>(
              shopApi(shopCode, `staff/${path}`),
              (body ?? {}) as Record<string, unknown>,
            )
          : api<T>(shopApi(shopCode, `staff/${path}`), {
              method,
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
      // A write invalidates every cached read for this merchant session; the
      // pages reload what they need right after a successful mutation.
      return write ? result.finally(() => resourceCache.clear()) : result;
    },
    [shopCode],
  );
}

/**
 * Reads are cached per shop and path so switching tabs shows the last known
 * data instead of blanking the panel behind a "loading" line while the request
 * runs. Every mount still refetches, so the cache only removes the flash.
 */
const resourceCache = new Map<string, unknown>();

export function useResource<T>(path: string | null) {
  const request = useStaffApi();
  const { shopCode } = useMerchant();
  const key = path === null ? null : `${shopCode}:${path}`;
  const [data, setData] = useState<T | null>(() =>
    key ? ((resourceCache.get(key) as T | undefined) ?? null) : null,
  );
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    let current = true;
    setError("");
    if (path === null || key === null) {
      setData(null);
      return;
    }
    const cached = resourceCache.get(key) as T | undefined;
    if (cached !== undefined) setData(cached);
    request<T>(path)
      .then((result) => {
        resourceCache.set(key, result);
        if (current) setData(result);
      })
      .catch((error) => {
        if (current) setError(staffMessage(error));
      });
    return () => {
      current = false;
    };
    // `key` covers path and shop; depending on the request itself would refetch
    // whenever the merchant context re-renders.
  }, [request, path, key, revision]);
  return { data, error, reload };
}
export function Field({
  label,
  unit,
  children,
}: {
  label: string;
  /** Shown inside the right edge of the input, so the label stays a plain noun. */
  unit?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <label className="grid min-w-0 gap-1.5 text-[12.5px] font-medium text-[var(--admin-text-2,rgb(var(--color-ink)/0.8))]">
      {t(label)}
      {unit ? (
        <span className="relative block [&>input]:pr-16">
          {children}
          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs font-normal text-ink/50">
            {t(unit)}
          </span>
        </span>
      ) : (
        children
      )}
    </label>
  );
}
export function State({
  error,
  empty = false,
}: {
  error?: string;
  empty?: boolean;
}) {
  const { t } = useI18n();
  return (
    <p
      className="py-10 text-center text-sm text-ink/60"
      role={error ? "alert" : "status"}
    >
      {error || t(empty ? "暂无记录" : "加载中...")}
    </p>
  );
}
export function Modal({
  title,
  children,
  close,
  dismissDisabled = false,
  wide = false,
  lg = false,
  xl = false,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  dismissDisabled?: boolean;
  /** Room for a multi-section form rather than a single short confirmation. */
  wide?: boolean;
  /** Balanced sidebar + form dialog for standard resource editing. */
  lg?: boolean;
  /** A wide multi-column workbench dialog (e.g. Bot broadcasts/replies or records). */
  xl?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useI18n();
  useRegisterTourModal();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      onCancel={event => { if (dismissDisabled) event.preventDefault(); else close(); }}
      className={`admin-modal m-auto max-h-[90dvh] w-[calc(100%-2rem)] overflow-y-auto p-0 text-ink transition-[max-width] duration-150 ${xl ? "max-w-7xl" : lg ? "max-w-4xl" : wide ? "max-w-2xl" : "max-w-xl"}`}
      aria-label={t(title)}
    >
      <header className="admin-modal-header sticky top-0 z-10 flex items-center justify-between gap-4 px-6 py-4">
        <h2 className="text-[17px] font-medium tracking-[-0.01em]">{t(title)}</h2>
        <button
          type="button"
          className="admin-icon-btn -mr-2"
          onClick={close}
          disabled={dismissDisabled}
          aria-label={t("关闭")}
        >
          <X size={18} />
        </button>
      </header>
      <TourModalBanner />
      <div className="p-6">{children}</div>
    </dialog>
  );
}
export function ActionForm({
  children,
  submit,
  label = "保存",
  done,
  onResult,
  sticky = false,
  noValidate = false,
  submitDisabled = false,
}: {
  children: ReactNode;
  submit: (form: FormData) => Promise<unknown>;
  label?: string;
  done: () => void;
  /** Disable submit when the form has nothing valid to send. */
  submitDisabled?: boolean;
  /**
   * Return `true` to keep the form open after a successful submit. Used where
   * the response carries something that can only be shown once, such as a
   * freshly minted device token.
   */
  onResult?: (result: unknown) => boolean;
  /**
   * Keep the submit button in view while the form is longer than the dialog.
   * A long form whose only button sits past the fold looks unsaveable.
   */
  sticky?: boolean;
  /**
   * Let the caller validate instead of the browser. Required when part of the
   * form lives in a collapsed container: the browser cannot focus a hidden
   * field, so it would block submit with no visible message.
   */
  noValidate?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { t } = useI18n();
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    // `new FormData(form)` drops the button that submitted the form, so a
    // second submit button cannot tell the handler what it was asked to do.
    // Passing the submitter keeps that intent in the payload.
    const submitter =
      event.nativeEvent instanceof SubmitEvent
        ? event.nativeEvent.submitter
        : null;
    const form = new FormData(event.currentTarget, submitter);
    setBusy(true);
    setError("");
    try {
      const result = await submit(form);
      if (!onResult?.(result)) done();
    } catch (error) {
      setError(error instanceof Error ? staffMessage(error) : t("操作失败"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={save} noValidate={noValidate || undefined}>
      <fieldset disabled={busy} className="grid gap-4">
        {children}
        {!sticky && error && (
          <p role="alert" className="text-sm text-coral">
            {error}
          </p>
        )}
        <div
          className={
            sticky
              ? "sticky bottom-0 -mx-6 -mb-6 mt-2 border-t border-[var(--admin-outline-soft,rgb(var(--color-ink)/0.1))] bg-panel px-6 py-4"
              : undefined
          }
        >
          {/* A sticky submit button stays visible past the fold; its error has
              to travel with it, or the user presses Save and sees nothing. */}
          {sticky && error && (
            <p role="alert" className="mb-3 text-sm text-coral">
              {error}
            </p>
          )}
          <button className={`${primary} justify-self-start`} disabled={submitDisabled}>{t(busy ? "处理中…" : label)}</button>
        </div>
      </fieldset>
    </form>
  );
}
export function Table({
  headers,
  children,
}: {
  headers: string[];
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="admin-table-wrap">
      <table className="admin-table min-w-[34rem]">
        <thead>
          <tr>
            {headers.map((h) => (
              <th key={h}>{t(h)}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
export const cell = "px-4 py-3 align-middle";
/** Copy with visible feedback; `failed` keeps the value selectable when denied. */
export function useCopy() {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = useCallback(async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      setState("failed");
    }
    window.setTimeout(() => setState("idle"), 1800);
  }, []);
  return [state, copy] as const;
}
export function CopyValue({ label, value }: { label: string; value: string }) {
  const { t } = useI18n();
  const [state, copy] = useCopy();
  return (
    <div className="grid gap-1">
      <span className="text-xs text-ink/60">{t(label)}</span>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 select-all break-all rounded-xl border border-ink/10 bg-ink/[0.025] px-3 py-2 text-sm">
          {value}
        </code>
        <button className={button} type="button" onClick={() => copy(value)}>
          {t(state === "copied" ? "已复制" : state === "failed" ? "复制失败" : "复制")}
        </button>
      </div>
    </div>
  );
}
export function NumberInput({
  value,
  onChange,
  integer = false,
  allowNegative = false,
  onFocus,
  onBlur,
  inputMode,
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange"> & {
  value: number;
  onChange: (value: number) => void;
  integer?: boolean;
  allowNegative?: boolean;
}) {
  const [raw, setRaw] = useState(() => formatNumericValue(value));
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setRaw(formatNumericValue(value));
  }, [value]);
  const resolvedInputMode =
    inputMode ?? (allowNegative ? undefined : integer ? "numeric" : "decimal");
  return (
    <input
      {...rest}
      type="text"
      inputMode={resolvedInputMode}
      autoComplete="off"
      spellCheck={false}
      value={raw}
      onFocus={(e) => {
        focused.current = true;
        onFocus?.(e);
      }}
      onBlur={(e) => {
        focused.current = false;
        setRaw(formatNumericValue(value));
        onBlur?.(e);
      }}
      onChange={(e) => {
        const next = e.target.value.trim();
        if (!isValidNumericDraft(next, { integer, allowNegative })) return;
        setRaw(next);
        const parsed = parseNumericDraft(next, { integer, allowNegative });
        if (parsed !== null) onChange(parsed);
      }}
    />
  );
}
export type Player = {
  paymentMode?: "cashier";
  id: string;
  displayName: string;
  /** Dynamically referenced display name resolved by the shop's `player.display_name_rule`. */
  defaultName?: string;
  walletTotal: number;
  status: string;
  activeSessionId: string | null;
  hasUnpaidSession?: boolean;
  identities?: { provider: string; subject: string; names?: Record<string, string>; displayName?: string }[];
};

/** Format a player identity's flat scoped names for merchant UI display. */
export function formatIdentityDisplayName(
  identity: { names?: Record<string, string>; displayName?: string },
  t: ReturnType<typeof useI18n>["t"],
): string | undefined {
  const flat = identity.names ?? (identity.displayName ? { default: identity.displayName } : undefined);
  const { defaultName, extraNames } = collectIdentityNames(flat);
  if (defaultName && extraNames.length === 0) return defaultName;
  if (defaultName && extraNames.length === 1) return `${defaultName} / ${extraNames[0]}`;
  if (defaultName && extraNames.length > 1) return `${defaultName} (${t("+{count} 个别名", { count: extraNames.length })})`;
  if (extraNames.length === 1) return extraNames[0];
  if (extraNames.length > 1) return `${extraNames[0]} (${t("+{count} 个别名", { count: extraNames.length - 1 })})`;
  return undefined;
}
/**
 * Who is in the shop and where, as the server lists them: each person once, at
 * the resource they occupy or their most specific plan.
 */
export type Roster = {
  total: number;
  groups: Array<{
    kind: "resource" | "plan";
    id: string | null;
    name: string;
    capacity?: number;
    members: Array<{ playerId: string; displayName: string | null }>;
  }>;
};

export type LivePlayer = {
  quoteState?: "loading" | "ready" | "error";
  quoteError?: string;
  paymentMode?: "cashier";
  timeline?: import("@prism/core").BillTimeline;
  status: string;
  identities?: { provider: string; subject: string; names?: Record<string, string>; displayName?: string }[];
  playerId: string;
  displayName: string;
  /** Dynamically referenced display name resolved by the shop's `player.display_name_rule`. */
  defaultName?: string;
  walletTotal: number;
  stayDurationMinutes: number;
  estimatedTotal: number | null;
  globalCapWindows: {
    key: string; ruleLabel: string; windowStartedAt: string; windowEndedAt: string;
    priceCap: number; paidBefore: number; currentAmount: number; amountApplied: number; priceCapReached: boolean;
  }[];
  sessions: {
    id: string; label?: string; startedAt: string; endedAt: string | null;
    /** The plan the session bills; null for the unpriced placeholder session. */
    pricingConfigId?: string | null;
    status: "active" | "closed"; elapsedMinutes: number; currentImpact: number | null;
    pricingCharges: { pricingConfigId: string; planName: string; ruleLabel: string; amount: number }[];
    pricingSegments: {
      pricingConfigId: string; ruleId: string; planName: string; ruleLabel: string;
      ruleTimeRange: { start: string; end: string } | null;
      actualStartedAt: string; actualEndedAt: string; amount: number;
      intervalCap: number; intervalCapReached: boolean;
    }[];
  }[];
};
export type Asset = {
  type: string;
  code: string;
  name: string;
  status: string;
  stackable: boolean;
  pricingEffectId: string | null;
  pricingEffect?: import("./asset-types").Effect | null;
  activeAt?: string | null;
  expiresAt?: string | null;
  metadata?: Record<string, unknown> | null;
};
export type Preview = {
  timeline?: import("@prism/core").BillTimeline;
  settlementPreview: { total: number };
  chargeItems: { label: string; amount: number }[];
  adjustments: { label: string; amount: number }[];
  wallet: { balanceBefore: number; balanceAfter: number };
};

/**
 * Staff see the player-facing text plus the server's own wording when they
 * differ, which is often the more specific of the two.
 */
export function staffMessage(error: Error): string {
  const reason = (error as { reason?: unknown }).reason;
  return typeof reason === "string" && reason && reason !== error.message ? `${error.message}（${reason}）` : error.message;
}
