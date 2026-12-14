import { useState } from "react";
import { Check, Plus, X } from "lucide-react";
import { normalizeBotReplyChannel, parseBotChatChannel } from "@prism/core";
import type { ShopBotChat } from "../../api";
import { useI18n } from "../../i18n";
import { button, buttonQuiet, input } from "./shared";

function providerLabel(provider: string, t: (key: string) => string): string {
  if (provider === "qqbot") return t("QQ 官方");
  if (provider === "onebot") return "OneBot";
  return provider;
}

function normalizeTarget(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "*") return "*";
  return normalizeBotReplyChannel(trimmed);
}

/**
 * Visual multi-target chat picker shared across reply groups and announcement groups.
 * Renders discovered/configured shop chats as toggleable chips while keeping manual address entry available.
 */
export function BotTargetPicker({
  value,
  onChange,
  shopChats,
  allowWildcard = false,
  onOpenChatsTab,
}: {
  value: readonly string[];
  onChange: (next: string[]) => void;
  shopChats: ShopBotChat[];
  allowWildcard?: boolean;
  onOpenChatsTab?: () => void;
}) {
  const { t } = useI18n();
  const [manualInput, setManualInput] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);

  const normalizedValue = value.map(normalizeTarget).filter(Boolean);
  const selectedSet = new Set(normalizedValue);
  const knownChannelSet = new Set(shopChats.map((chat) => chat.channel));
  const extraTargets = normalizedValue.filter((target) => target !== "*" && !knownChannelSet.has(target));

  const toggle = (rawTarget: string) => {
    const target = normalizeTarget(rawTarget);
    if (!target) return;
    if (selectedSet.has(target)) {
      onChange(normalizedValue.filter((item) => item !== target));
    } else {
      onChange([...normalizedValue, target]);
    }
  };

  const addManual = () => {
    const raw = manualInput.trim();
    if (!raw) return;
    if (raw === "*") {
      if (!allowWildcard) {
        setManualError(t("播报组不支持 * 通配符，请填写具体群聊或私聊地址。"));
        return;
      }
      if (!selectedSet.has("*")) onChange([...normalizedValue, "*"]);
      setManualInput("");
      setManualError(null);
      return;
    }
    const parsed = parseBotChatChannel(raw);
    if (!parsed) {
      setManualError(t("格式应为 平台:群号 或 平台:private:用户号（例如 onebot:123456）"));
      return;
    }
    if (!selectedSet.has(parsed.channel)) {
      onChange([...normalizedValue, parsed.channel]);
    }
    setManualInput("");
    setManualError(null);
  };

  return (
    <div className="grid gap-2.5">
      {(allowWildcard || shopChats.length > 0) && (
        <div className="flex flex-wrap gap-1.5">
          {allowWildcard && (
            <button
              type="button"
              aria-pressed={selectedSet.has("*")}
              onClick={() => toggle("*")}
              className={`focus-ring inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs transition-colors ${
                selectedSet.has("*")
                  ? "border-mint/55 bg-mint/12 font-medium text-ink"
                  : "border-ink/12 bg-panel text-ink/75 hover:border-ink/25 hover:text-ink"
              }`}
            >
              {selectedSet.has("*") && <Check size={13} className="shrink-0 text-[#23815d] dark:text-emerald-400" />}
              <span>{t("全部未指定聊天 (*)")}</span>
            </button>
          )}
          {shopChats.map((chat) => {
            const active = selectedSet.has(chat.channel);
            const shortId = chat.targetId.length > 10 ? `…${chat.targetId.slice(-6)}` : chat.targetId;
            return (
              <button
                key={chat.channel}
                type="button"
                aria-pressed={active}
                title={chat.channel}
                onClick={() => toggle(chat.channel)}
                className={`focus-ring inline-flex max-w-full items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-left text-xs transition-colors ${
                  active
                    ? "border-mint/55 bg-mint/12 font-medium text-ink"
                    : "border-ink/12 bg-panel text-ink/75 hover:border-ink/25 hover:text-ink"
                }`}
              >
                {active && <Check size={13} className="shrink-0 text-[#23815d] dark:text-emerald-400" />}
                <span className="truncate font-medium">{chat.displayName}</span>
                {chat.remark && chat.fetchedName && chat.remark !== chat.fetchedName && (
                  <span className="truncate text-[11px] text-ink/45">({chat.fetchedName})</span>
                )}
                <span className="shrink-0 rounded bg-ink/[0.06] px-1.5 py-0.5 text-[10px] font-normal text-ink/60">
                  {providerLabel(chat.provider, t)} · {shortId}
                </span>
                {chat.rejectProactive && !allowWildcard && (
                  <span className="shrink-0 rounded bg-coral/10 px-1.5 py-0.5 text-[10px] font-normal text-coral">
                    {t("拒收主动推送")}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {extraTargets.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {extraTargets.map((target) => (
            <span
              key={target}
              className="inline-flex items-center gap-1 rounded-lg border border-ink/15 bg-ink/[0.03] px-2 py-1 font-mono text-xs text-ink/80"
            >
              <span>{target}</span>
              <button
                type="button"
                aria-label={`${t("移除")} ${target}`}
                className={`${buttonQuiet} !min-h-0 !p-0.5 text-ink/50 hover:text-coral`}
                onClick={() => toggle(target)}
              >
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <input
          className={`${input} !min-h-8 flex-1 min-w-[11rem] !py-1 font-mono text-xs`}
          value={manualInput}
          placeholder={t("手动输入地址（如 onebot:123456）")}
          onChange={(e) => {
            setManualInput(e.target.value);
            if (manualError) setManualError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addManual();
            }
          }}
        />
        <button
          type="button"
          className={`${button} !min-h-8 !rounded-xl !px-2.5 !py-1 !text-xs shrink-0`}
          onClick={addManual}
        >
          <Plus size={13} aria-hidden="true" />
          {t("添加")}
        </button>
      </div>
      {manualError && <p className="text-xs text-coral">{manualError}</p>}

      {shopChats.length === 0 && (
        <p className="flex flex-wrap items-center gap-1 text-xs leading-relaxed text-ink/55">
          <span>{t("暂未收录群聊。机器人在群里进群或收到消息后会自动出现在这里。")}</span>
          {onOpenChatsTab && (
            <button
              type="button"
              className="underline decoration-ink/30 underline-offset-2 hover:text-ink"
              onClick={onOpenChatsTab}
            >
              {t("前往「群聊」管理")}
            </button>
          )}
        </p>
      )}
    </div>
  );
}
