import {
  getBotAdapterCapabilities,
  type BotAdapterCapabilities,
  type BotConfigV2,
  type BotEntryPricingRef,
  type PricingConfig,
} from "@prism/core";
import type { ResourceGroup, ShopBotChat } from "../../../api";
import { useI18n } from "../../../i18n";
import { Field, input } from "../shared";

/**
 * Derive effective runtime adapter capabilities from a Bot's config.
 * When a QQ Official Bot disables Markdown rich messages, interactive buttons are also suppressed.
 */
export function effectiveBotAdapterCapabilities(config: BotConfigV2): BotAdapterCapabilities {
  const base = getBotAdapterCapabilities(config.connection.adapter);
  if (
    config.connection.adapter === "qq_official" &&
    config.connection.qqOfficial?.richMessages === false
  ) {
    return {
      ...base,
      buttons: {
        ...base.buttons,
        supported: false,
      },
    };
  }
  return base;
}

/**
 * Build a deduplicated channel -> human label list combining live directory chats,
 * manual remarks, and any configured channel keys (access bindings / command overrides).
 */
export function buildChatLabelMap(
  chats: readonly ShopBotChat[],
  remarks: Readonly<Record<string, string>>,
  extraChannels: readonly string[] = [],
): Array<{ channel: string; label: string }> {
  const map = new Map<string, string>();
  for (const chat of chats) {
    const label =
      chat.fetchedName?.trim() ||
      remarks[chat.channel]?.trim() ||
      chat.remark?.trim() ||
      chat.channel;
    map.set(chat.channel, label);
  }
  for (const ch of extraChannels) {
    if (!map.has(ch)) {
      map.set(ch, remarks[ch]?.trim() || ch);
    }
  }
  return [...map.entries()].map(([channel, label]) => ({ channel, label }));
}

/** Shared `/login` entry pricing selector used by both global Bot Setup and per-chat override drawer. */
export function EntryPricingSelector({
  value,
  allowInherit = false,
  resourceGroups,
  startablePlans,
  disabled = false,
  label,
  selectClassName = input,
  onChange,
}: {
  value: BotEntryPricingRef | undefined;
  allowInherit?: boolean;
  resourceGroups: readonly ResourceGroup[];
  startablePlans: readonly PricingConfig[];
  disabled?: boolean;
  label?: string;
  selectClassName?: string;
  onChange: (next: BotEntryPricingRef | undefined) => void;
}) {
  const { t } = useI18n();
  const modeValue: BotEntryPricingRef["mode"] | "inherit" = value?.mode ?? (allowInherit ? "inherit" : "none");

  const modeSelect = (
    <select
      disabled={disabled}
      className={selectClassName}
      value={modeValue}
      onChange={(e) => {
        const mode = e.target.value as BotEntryPricingRef["mode"] | "inherit";
        if (mode === "inherit") {
          onChange(undefined);
        } else if (mode === "none") {
          onChange({ mode: "none", targetId: null });
        } else if (mode === "resource_group") {
          onChange({ mode: "resource_group", targetId: null });
        } else {
          onChange({ mode: "plan", targetId: startablePlans[0]?.id ?? null });
        }
      }}
    >
      {allowInherit && <option value="inherit">{t("跟随机器人默认")}</option>}
      <option value="none">{t("不计费（/login 提示无需入场）")}</option>
      <option value="resource_group">{t("按资源组默认方案")}</option>
      <option value="plan">{t("指定计费方案")}</option>
    </select>
  );

  return (
    <>
      {label ? <Field label={label}>{modeSelect}</Field> : modeSelect}

      {value?.mode === "resource_group" && (
        <Field label={t("选择资源组")}>
          <select
            disabled={disabled}
            className={selectClassName}
            value={value.targetId ?? ""}
            onChange={(e) =>
              onChange({
                mode: "resource_group",
                targetId: e.target.value || null,
              })
            }
          >
            <option value="">{t("默认资源组")}</option>
            {resourceGroups
              .filter((g) => !g.isDefault)
              .map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
          </select>
        </Field>
      )}

      {value?.mode === "plan" && (
        <Field label={t("选择计费方案")}>
          <select
            disabled={disabled}
            className={selectClassName}
            value={value.targetId ?? ""}
            onChange={(e) =>
              onChange({
                mode: "plan",
                targetId: e.target.value || null,
              })
            }
          >
            {startablePlans.length === 0 && (
              <option value="">{t("暂无可用的计费方案")}</option>
            )}
            {startablePlans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
      )}
    </>
  );
}
