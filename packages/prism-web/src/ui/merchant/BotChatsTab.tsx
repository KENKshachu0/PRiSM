import { useState } from "react";
import { Plus, RefreshCw, Trash2 } from "lucide-react";
import { parseBotChatChannel } from "@prism/core";
import {
  api,
  type ShopBotChat,
  type ShopBotChatConfig,
  type ShopBotChatDirectory,
} from "../../api";
import { useI18n } from "../../i18n";
import { Field, button, buttonQuiet, input } from "./shared";

function providerLabel(provider: string, t: (key: string) => string): string {
  if (provider === "qqbot") return t("QQ 官方");
  if (provider === "onebot") return "OneBot";
  return provider;
}

function buildPayload(
  currentChats: ShopBotChat[],
  override?: { channel: string; name?: string; remove?: boolean },
): ShopBotChatConfig[] {
  const result: ShopBotChatConfig[] = [];
  let handled = false;
  for (const chat of currentChats) {
    if (override && chat.channel === override.channel) {
      handled = true;
      if (override.remove) continue;
      const cleanName = override.name?.trim() ?? "";
      result.push({ channel: chat.channel, ...(cleanName ? { name: cleanName } : {}) });
      continue;
    }
    if (chat.remark !== undefined || chat.manual) {
      const cleanName = chat.remark?.trim() ?? "";
      result.push({ channel: chat.channel, ...(cleanName ? { name: cleanName } : {}) });
    }
  }
  if (override && !override.remove && !handled) {
    const cleanName = override.name?.trim() ?? "";
    result.push({ channel: override.channel, ...(cleanName ? { name: cleanName } : {}) });
  }
  return result;
}

function CopyAddrButton({ value }: { value: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={`${buttonQuiet} !min-h-7 !px-2 !text-xs`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        } catch {
          // Clipboard access can be denied; value remains selectable.
        }
      }}
    >
      {t(copied ? "已复制" : "复制")}
    </button>
  );
}

/**
 * Shop-wide Bot chat directory tab (`bot.chats` + runtime-observed groups across all adapters).
 */
export function BotChatsTab({
  shopId,
  chats,
  bots,
  loading,
  error,
  onReload,
  onUpdated,
}: {
  shopId: string;
  chats: ShopBotChat[];
  bots: ShopBotChatDirectory["bots"];
  loading: boolean;
  error: string | null;
  onReload: () => void;
  onUpdated: (directory: ShopBotChatDirectory) => void;
}) {
  const { t } = useI18n();
  const [draftRemarks, setDraftRemarks] = useState<Record<string, string>>({});
  const [savingChannel, setSavingChannel] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveOk, setSaveOk] = useState<string | null>(null);
  const [newChannel, setNewChannel] = useState("");
  const [newRemark, setNewRemark] = useState("");

  const botNameById = new Map(bots.map((bot) => [bot.id, bot.name]));

  async function saveDirectory(nextChats: ShopBotChatConfig[], okMessage: string, channelKey: string) {
    setSavingChannel(channelKey);
    setSaveError(null);
    setSaveOk(null);
    try {
      const updated = await api<ShopBotChatDirectory>(
        `/api/v1/merchant/bot-chats?shopId=${encodeURIComponent(shopId)}`,
        {
          method: "PUT",
          body: JSON.stringify({ shopId, chats: nextChats }),
        },
      );
      onUpdated(updated);
      setSaveOk(okMessage);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : t("保存群聊目录失败"));
    } finally {
      setSavingChannel(null);
    }
  }

  const handleSaveRemark = async (chat: ShopBotChat) => {
    const nextRemark = (draftRemarks[chat.channel] ?? chat.remark ?? "").trim();
    await saveDirectory(
      buildPayload(chats, { channel: chat.channel, name: nextRemark }),
      t("已保存备注"),
      chat.channel,
    );
    setDraftRemarks((prev) => {
      const copy = { ...prev };
      delete copy[chat.channel];
      return copy;
    });
  };

  const handleRemoveManual = async (chat: ShopBotChat) => {
    await saveDirectory(
      buildPayload(chats, { channel: chat.channel, remove: true }),
      t("已移除手填群聊"),
      chat.channel,
    );
  };

  const handleAddManual = async () => {
    const parsed = parseBotChatChannel(newChannel);
    if (!parsed) {
      setSaveError(t("地址格式应为 平台:群号 或 平台:private:用户号（例如 onebot:123456）"));
      return;
    }
    const remark = newRemark.trim();
    await saveDirectory(
      buildPayload(chats, { channel: parsed.channel, ...(remark ? { name: remark } : {}) }),
      t("已添加到群聊目录"),
      "__add__",
    );
    setNewChannel("");
    setNewRemark("");
  };

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-ink/60">
          {t("本店所有 Bot 共用一套群聊目录；机器人进群、响应群内命令或从 OneBot 收到群名时会自动收录，可直接用于「命令」回复组与「播报」目标选择器。")}
        </p>
        <button
          type="button"
          className={`${button} !min-h-8 !rounded-xl !px-3 !py-1 !text-xs shrink-0`}
          disabled={loading}
          onClick={onReload}
        >
          <RefreshCw size={13} className={loading ? "animate-spin" : ""} aria-hidden="true" />
          {t("刷新")}
        </button>
      </div>

      {(error || saveError) && (
        <p role="alert" className="rounded-xl border border-coral/25 bg-coral/[0.06] px-3 py-2 text-xs text-coral">
          {saveError ?? error}
        </p>
      )}
      {saveOk && !saveError && (
        <p role="status" className="rounded-xl border border-mint/30 bg-mint/[0.08] px-3 py-2 text-xs text-ink">
          {saveOk}
        </p>
      )}

      <div className="bill-entry !mb-0 grid gap-2.5">
        <span className="text-sm font-medium">{t("手动添加群聊 / 私聊")}</span>
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <Field label="聊天地址">
            <input
              className={`${input} !min-h-9 font-mono text-xs`}
              placeholder={t("onebot:123456 或 qqbot:OPENID")}
              value={newChannel}
              onChange={(e) => setNewChannel(e.target.value)}
            />
          </Field>
          <Field label="群备注名（选填）">
            <input
              className={`${input} !min-h-9 text-xs`}
              placeholder={t("例如：店铺通知群")}
              maxLength={64}
              value={newRemark}
              onChange={(e) => setNewRemark(e.target.value)}
            />
          </Field>
          <div className="flex items-end">
            <button
              type="button"
              disabled={savingChannel === "__add__" || !newChannel.trim()}
              className={`${button} !min-h-9 !rounded-xl !px-3.5 !py-1.5 !text-xs w-full sm:w-auto`}
              onClick={handleAddManual}
            >
              <Plus size={14} aria-hidden="true" />
              {t("添加")}
            </button>
          </div>
        </div>
      </div>

      {chats.length === 0 ? (
        <div className="bill-entry !mb-0 py-6 text-center text-xs text-ink/55">
          {loading
            ? t("正在加载群聊目录…")
            : t("暂未收录到任何群聊或私聊。机器人在群里进群或收到消息后会自动出现在这里，也可以在上方手动添加。")}
        </div>
      ) : (
        <div className="grid gap-2.5">
          {chats.map((chat) => {
            const currentRemark = draftRemarks[chat.channel] ?? (chat.remark ?? "");
            const remarkDirty = currentRemark.trim() !== (chat.remark ?? "");
            const saving = savingChannel === chat.channel;
            return (
              <div
                key={chat.channel}
                className="grid gap-2 rounded-xl border border-ink/10 bg-panel p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm font-medium text-ink">{chat.displayName}</span>
                    <span className="rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink/70">
                      {providerLabel(chat.provider, t)} · {t(chat.kind === "private" ? "私聊" : "群聊")}
                    </span>
                    {chat.fetchedName && (
                      <span className="rounded-full bg-mint/12 px-2 py-0.5 text-[11px] text-[#23815d] dark:text-emerald-400">
                        {t("平台群名：{name}", { name: chat.fetchedName })}
                      </span>
                    )}
                    {chat.manual && (
                      <span className="rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink/60">
                        {t("手动添加")}
                      </span>
                    )}
                    {chat.rejectProactive && (
                      <span className="rounded-full bg-coral/10 px-2 py-0.5 text-[11px] text-coral">
                        {t("拒收主动推送")}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <CopyAddrButton value={chat.channel} />
                    {chat.manual && (
                      <button
                        type="button"
                        disabled={saving}
                        className={`${buttonQuiet} !min-h-7 !px-2 text-ink/55 hover:text-coral`}
                        title={t("移除手填群聊")}
                        onClick={() => handleRemoveManual(chat)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink/55">
                  <code className="break-all font-mono">{chat.channel}</code>
                  {chat.botIds.length > 0 && (
                    <span>
                      · {t("Bot：")}{chat.botIds.map((id) => botNameById.get(id) ?? id).join("、")}
                    </span>
                  )}
                  {chat.lastSeenAt && (
                    <span>· {t("最近活跃：{time}", { time: chat.lastSeenAt.slice(0, 16).replace("T", " ") })}</span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    className={`${input} !min-h-8 !py-1 !text-xs flex-1 min-w-[12rem]`}
                    maxLength={64}
                    placeholder={
                      chat.fetchedName
                        ? t("覆盖平台群名的备注（留空则直接使用平台群名）")
                        : t("填写群备注名（选填，便于在回复组与播报组识别）")
                    }
                    value={currentRemark}
                    onChange={(e) =>
                      setDraftRemarks((prev) => ({ ...prev, [chat.channel]: e.target.value }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && remarkDirty) {
                        e.preventDefault();
                        void handleSaveRemark(chat);
                      }
                    }}
                  />
                  <button
                    type="button"
                    disabled={!remarkDirty || saving}
                    className={`${button} !min-h-8 !rounded-xl !px-3 !py-1 !text-xs shrink-0`}
                    onClick={() => handleSaveRemark(chat)}
                  >
                    {t(saving ? "保存中…" : "保存备注")}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
