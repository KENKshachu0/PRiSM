import { useState } from "react";
import {
  BOT_COMMAND_CATALOG,
  MAX_BOT_CHAT_RULES,
  botCommandDisplayLabel,
  normalizeBotChatRuleChannel,
  resolveBotAdapterId,
  type BotChatRole,
  type BotChatRule,
  type BotCommandId,
} from "@prism/core";
import type { BotSettings } from "../../api";
import { useI18n } from "../../i18n";
import { QqOfficialDisplayFields } from "./QqOfficialBotFields";
import { Field, input } from "./shared";

const toggleRowClass =
  "flex cursor-pointer items-center justify-between gap-3 rounded-2xl bg-[var(--admin-card)] px-3.5 py-2.5 text-sm transition-colors hover:bg-[var(--admin-surface-hi)]";

const playerCatalog = BOT_COMMAND_CATALOG.filter((c) => !c.staffOnly);
const staffCatalog = BOT_COMMAND_CATALOG.filter((c) => !!c.staffOnly);

/**
 * Unified Tab 2 ("默认与行为") inside a Bot resource:
 * combines fallback (`*`) default chat rules, global staff/door/idle settings,
 * and QQ Official message display & interaction options into one place.
 */
export function BotDefaultsPanel({
  bot,
  onChangeBot,
  doors,
  privacyModeEnabled,
  onOpenChatsTab,
}: {
  bot: BotSettings;
  onChangeBot: (patch: Partial<BotSettings>) => void;
  doors: ReadonlyArray<{ id: string; name: string }>;
  privacyModeEnabled: boolean;
  onOpenChatsTab?: () => void;
}) {
  const { t } = useI18n();
  const [limitError, setLimitError] = useState<string | null>(null);

  const rules = bot.chatRules ?? [];
  const wildcardRule = rules.find((r) => normalizeBotChatRuleChannel(r.channel) === "*") ?? null;
  const defaultRole: BotChatRole = wildcardRule?.role ?? "player";
  const effectiveDefaultCmdMode: "all" | "readonly" =
    wildcardRule?.commandMode && wildcardRule.commandMode !== "inherit"
      ? wildcardRule.commandMode
      : bot.playerCommands;
  const wildcardDisabledSet = new Set(wildcardRule?.disabledCommands ?? []);
  const aliases = bot.commandAliases ?? {};

  const updateWildcardRule = (
    patch: Partial<Pick<BotChatRule, "role" | "disabledCommands" | "ignorePrivacyMode">>,
    extraBotPatch?: Partial<BotSettings>,
  ) => {
    setLimitError(null);
    const nextRole: BotChatRole = patch.role ?? wildcardRule?.role ?? "player";
    const rawDisabled = patch.disabledCommands !== undefined ? patch.disabledCommands : wildcardRule?.disabledCommands;
    const nextDisabled = rawDisabled ? [...new Set(rawDisabled)] : [];
    const nextIgnorePrivacy =
      patch.ignorePrivacyMode !== undefined ? !!patch.ignorePrivacyMode : !!wildcardRule?.ignorePrivacyMode;

    const hasReplyTemplates =
      !!wildcardRule?.replyTemplates && Object.keys(wildcardRule.replyTemplates).length > 0;
    const hasReplyButtons =
      !!wildcardRule?.replyButtons && Object.keys(wildcardRule.replyButtons).length > 0;

    const nextList = rules.filter((r) => normalizeBotChatRuleChannel(r.channel) !== "*");

    // Keep chatRules minimal when wildcard is purely back to standard defaults.
    if (
      nextRole === "player" &&
      nextDisabled.length === 0 &&
      !nextIgnorePrivacy &&
      !hasReplyTemplates &&
      !hasReplyButtons
    ) {
      onChangeBot({ ...extraBotPatch, chatRules: nextList });
      return;
    }

    if (!wildcardRule && nextList.length >= MAX_BOT_CHAT_RULES) {
      setLimitError(t("群聊规则已达上限，请先清理部分按群规则后再调整默认规则。"));
      return;
    }

    const updatedWildcard: BotChatRule = {
      channel: "*",
      role: nextRole,
      ...(nextDisabled.length > 0 ? { disabledCommands: nextDisabled } : {}),
      ...(nextIgnorePrivacy ? { ignorePrivacyMode: true } : {}),
      ...(hasReplyTemplates ? { replyTemplates: { ...wildcardRule!.replyTemplates } } : {}),
      ...(hasReplyButtons ? { replyButtons: structuredClone(wildcardRule!.replyButtons) } : {}),
    };
    onChangeBot({ ...extraBotPatch, chatRules: [...nextList, updatedWildcard] });
  };

  const changeDefaultPlayerCommands = (mode: "all" | "readonly") => {
    if (wildcardRule?.commandMode && wildcardRule.commandMode !== "inherit") {
      updateWildcardRule({}, { playerCommands: mode });
      return;
    }
    onChangeBot({ playerCommands: mode });
  };

  const toggleWildcardCommand = (cmdId: BotCommandId) => {
    const nextSet = new Set(wildcardDisabledSet);
    if (nextSet.has(cmdId)) nextSet.delete(cmdId);
    else nextSet.add(cmdId);
    updateWildcardRule({ disabledCommands: nextSet.size > 0 ? [...nextSet] : [] });
  };

  return (
    <div className="grid gap-4">
      <fieldset className="bill-entry !mb-0 grid gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="grid gap-0.5">
            <legend className="text-sm font-medium">{t("未单独配置群聊的默认规则")}</legend>
            <p className="text-xs leading-relaxed text-ink/55">
              {t("仅作用于当前 Bot 未单独配置的群聊与私聊；单个群聊可在「群聊」标签页中单独覆写角色、命令与播报。")}
            </p>
          </div>
          {onOpenChatsTab && (
            <button
              type="button"
              className="focus-ring shrink-0 rounded-lg px-2 py-1 text-xs font-medium text-ink/65 transition-colors hover:bg-ink/[0.05] hover:text-ink"
              onClick={onOpenChatsTab}
            >
              {t("查看群聊列表")}
            </button>
          )}
        </div>

        {limitError && (
          <p role="alert" className="rounded-xl border border-coral/25 bg-coral/[0.06] px-3 py-2 text-xs text-coral">
            {limitError}
          </p>
        )}

        <div className="grid gap-3 md:grid-cols-2">
          <div className="grid content-start gap-1.5">
            <span className="text-xs font-medium text-ink/70">{t("默认群聊角色")}</span>
            <div className="admin-segmented grid grid-cols-3" role="radiogroup" aria-label={t("默认群聊角色")}>
              {([
                ["player", "玩家群"],
                ["admin", "管理群"],
                ["disabled", "停用"],
              ] as const).map(([roleValue, label]) => (
                <button
                  key={roleValue}
                  type="button"
                  role="radio"
                  aria-checked={defaultRole === roleValue}
                  className="focus-ring admin-seg-btn !py-1.5 !text-xs"
                  onClick={() =>
                    updateWildcardRule({
                      role: roleValue,
                      ...(roleValue === "admin" && privacyModeEnabled ? { ignorePrivacyMode: true } : {}),
                    })
                  }
                >
                  {t(label)}
                </button>
              ))}
            </div>
            <p className="text-[11px] leading-relaxed text-ink/50">
              {defaultRole === "admin"
                ? t("未单独配置的群与私聊默认开放店员面板与 PRiSM ID。")
                : defaultRole === "disabled"
                  ? t("仅在「群聊」里明确启用的群可用（白名单模式）。")
                  : t("玩家可使用自助命令，店员操作仍会校验个人权限。")}
            </p>
          </div>

          {defaultRole !== "disabled" && (
            <div className="grid content-start gap-1.5">
              <span className="text-xs font-medium text-ink/70">{t("默认玩家命令权限")}</span>
              <div className="admin-segmented grid grid-cols-2" role="radiogroup" aria-label={t("默认玩家命令权限")}>
                {(["all", "readonly"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={effectiveDefaultCmdMode === mode}
                    className="focus-ring admin-seg-btn !py-1.5 !text-xs"
                    onClick={() => changeDefaultPlayerCommands(mode)}
                  >
                    {t(mode === "all" ? "全部命令" : "只读")}
                  </button>
                ))}
              </div>
              <p className="text-[11px] leading-relaxed text-ink/50">
                {t("单个群聊未指定模式时默认继承这里的设置。")}
              </p>
            </div>
          )}
        </div>

        {defaultRole !== "disabled" && (
          <Field label="只读提示">
            <input
              className={input}
              maxLength={200}
              value={bot.readOnlyNotice}
              onChange={(e) => onChangeBot({ readOnlyNotice: e.target.value })}
            />
          </Field>
        )}

        <label className={toggleRowClass}>
          <span className="grid gap-0.5">
            <span>{t("默认忽略玩家隐私模式")}</span>
            {!privacyModeEnabled && (
              <span className="text-xs text-ink/50">{t("（店铺未开启隐私模式）")}</span>
            )}
          </span>
          <input
            type="checkbox"
            role="switch"
            className="admin-switch shrink-0"
            checked={!!wildcardRule?.ignorePrivacyMode}
            disabled={!privacyModeEnabled}
            onChange={(e) => updateWildcardRule({ ignorePrivacyMode: e.target.checked })}
          />
        </label>

        {defaultRole !== "disabled" && (
          <details
            open={wildcardDisabledSet.size > 0}
            className="rounded-xl border border-ink/10 bg-ink/[0.02] px-3 py-2.5"
          >
            <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-xs font-medium text-ink/80">
              <span>{t("默认禁用命令（可选）")}</span>
              {wildcardDisabledSet.size > 0 && (
                <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink/70">
                  {t("已禁用 {count} 项", { count: wildcardDisabledSet.size })}
                </span>
              )}
            </summary>
            <div className="mt-3 grid gap-3 border-t border-ink/[0.06] pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-ink/55">
                  {t("取消勾选的命令对本 Bot 未单独配置的群聊与私聊默认禁用。")}
                </p>
                {wildcardDisabledSet.size > 0 && (
                  <button
                    type="button"
                    className="focus-ring rounded text-xs font-medium text-ink/60 hover:text-ink hover:underline"
                    onClick={() => updateWildcardRule({ disabledCommands: [] })}
                  >
                    {t("全部恢复开放")}
                  </button>
                )}
              </div>
              <div className="grid gap-2">
                <span className="text-xs font-medium text-ink/55">{t("玩家可用命令")}</span>
                <div className="flex flex-wrap gap-1.5">
                  {playerCatalog.map((cmd) => {
                    const enabledCmd = !wildcardDisabledSet.has(cmd.id);
                    return (
                      <button
                        key={cmd.id}
                        type="button"
                        aria-pressed={enabledCmd}
                        onClick={() => toggleWildcardCommand(cmd.id)}
                        className={`focus-ring inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs transition-colors ${
                          enabledCmd
                            ? "border-mint/35 bg-mint/[0.08] font-medium text-ink"
                            : "border-ink/10 bg-ink/[0.03] text-ink/45 line-through"
                        }`}
                      >
                        <span className={`size-1.5 rounded-full ${enabledCmd ? "bg-mint" : "bg-ink/25"}`} aria-hidden="true" />
                        <span>{t(cmd.shortDesc)}</span>
                        <code className="font-mono text-[10px] opacity-65">/{botCommandDisplayLabel(cmd.id, aliases)}</code>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="grid gap-2">
                <span className="text-xs font-medium text-ink/55">{t("店员专用命令")}</span>
                <div className="flex flex-wrap gap-1.5">
                  {staffCatalog.map((cmd) => {
                    const enabledCmd = !wildcardDisabledSet.has(cmd.id);
                    return (
                      <button
                        key={cmd.id}
                        type="button"
                        aria-pressed={enabledCmd}
                        onClick={() => toggleWildcardCommand(cmd.id)}
                        className={`focus-ring inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs transition-colors ${
                          enabledCmd
                            ? "border-mint/35 bg-mint/[0.08] font-medium text-ink"
                            : "border-ink/10 bg-ink/[0.03] text-ink/45 line-through"
                        }`}
                      >
                        <span className={`size-1.5 rounded-full ${enabledCmd ? "bg-mint" : "bg-ink/25"}`} aria-hidden="true" />
                        <span>{t(cmd.shortDesc)}</span>
                        <code className="font-mono text-[10px] opacity-65">/{botCommandDisplayLabel(cmd.id, aliases)}</code>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </details>
        )}
      </fieldset>

      <fieldset className="bill-entry !mb-0 grid gap-3">
        <legend className="mb-0.5 text-sm font-medium">{t("店员权限与门锁")}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {([
            ["staffCommands", "店员代为操作"],
            ["powerOffStaffOnly", "仅店员可关机"],
          ] as const).map(([key, label]) => (
            <label key={key} className={toggleRowClass}>
              <span>{t(label)}</span>
              <input
                type="checkbox"
                role="switch"
                className="admin-switch"
                checked={bot[key]}
                onChange={(e) => onChangeBot({ [key]: e.target.checked })}
              />
            </label>
          ))}
        </div>
        <div className="grid gap-2.5 border-t border-ink/[0.06] pt-3">
          <label className={toggleRowClass}>
            <span>{t("入场后自动获取门锁密码")}</span>
            <input
              type="checkbox"
              role="switch"
              className="admin-switch"
              checked={bot.doorPasswordOnEntry}
              onChange={(e) => onChangeBot({ doorPasswordOnEntry: e.target.checked })}
            />
          </label>
          <Field label="默认门锁">
            <select
              className={input}
              value={bot.doorResourceId ?? ""}
              onChange={(e) => onChangeBot({ doorResourceId: e.target.value || null })}
            >
              <option value="">{t(doors.length === 1 ? "自动" : "未设置")}</option>
              {doors.map((door) => (
                <option key={door.id} value={door.id}>{door.name}</option>
              ))}
            </select>
          </Field>
          {bot.doorPasswordOnEntry && (
            <p className="text-xs text-ink/55">
              {t("玩家用 login／入场 进来时，Bot 会顺带生成一个门锁临时密码并回复；不下场也会在 3 分钟后失效。没有门锁时不生效。")}
            </p>
          )}
        </div>
      </fieldset>

      <div className="bill-entry !mb-0 grid gap-3">
        <Field label="闲置关机提醒提前量" unit="分钟">
          <input
            className={input}
            type="number"
            min="0"
            max="120"
            value={bot.idleReminderMinutes}
            onChange={(e) => onChangeBot({ idleReminderMinutes: Number(e.target.value) || 0 })}
          />
        </Field>
        <details className="border-t border-ink/[0.06] pt-3 text-xs text-ink/55">
          <summary className="cursor-pointer font-medium text-ink/70">{t("播报说明")}</summary>
          <p className="mt-2 leading-relaxed">
            {t("「尝试」是有人要求做某件事，以及结果：已发出表示机器接受了命令，不代表真的完成。「事实」是真的发生了的事，比如机器开了、游戏读到了卡。同时勾选会各播报一次。每个群聊在「群聊」标签页各自决定订阅哪些事件、用什么文案，同一个群不会重复收到同一条播报。本 Bot 自己触发的命令不会在原窗口重复播报。提前量为 0 时不发闲置关机提醒。")}
          </p>
        </details>
      </div>

      {resolveBotAdapterId(bot) === "qq_official" && (
        <QqOfficialDisplayFields
          value={bot.qqOfficial ?? { appId: "", sandbox: false }}
          onChange={(qqOfficial) => onChangeBot({ qqOfficial })}
        />
      )}
    </div>
  );
}
