import { useId, useState } from "react";
import {
  BOT_COMMAND_CATALOG,
  applyChineseDefaultAliases,
  botCommandDisplayLabel,
  botMessage,
  botMessageText,
  botReplyCommands,
  botReplyTemplates,
  botReplyTemplateError,
  defaultBotTemplateText,
  getBotAdapterCapabilities,
  renderBotReplyTemplate,
  resetDefaultAliasesToEnglish,
  type BotAdapterCapabilities,
  type BotAdapterId,
  type BotCommandAliasMap,
  type BotReplyGroup,
  type BotReplyGroupRole,
  type BotSceneButtonConfig,
} from "@prism/core";
import type { ShopBotChat } from "../../api";
import { useI18n } from "../../i18n";
import { Field, button, input, useMerchant } from "./shared";
import { BotButtonEditor } from "./BotButtonEditor";
import { BotTargetPicker } from "./BotTargetPicker";

const catalogByRuntimeKey = new Map(BOT_COMMAND_CATALOG.map((entry) => [entry.runtimeKey, entry]));

const newReplyGroup = (groups: readonly BotReplyGroup[]): BotReplyGroup => ({
  id: `reply-${Date.now().toString(36)}`,
  name: `回复组 ${groups.length + 1}`,
  to: [],
  ignorePrivacyMode: false,
  templates: {},
});

export function BotReplyEditor({
  value,
  onChange,
  buttons = {},
  onButtonsChange,
  groups = [],
  onGroupsChange,
  commandAliases = {},
  onCommandAliasesChange,
  adapterId = "koishi",
  adapterCaps: adapterCapsProp,
  privacyModeEnabled: privacyModeProp,
  shopChats = [],
  onOpenChatsTab,
  mode = "full",
  fallbackTemplates,
  fallbackButtons,
}: {
  value: Record<string, string>;
  onChange: (value: Record<string, string>) => void;
  buttons?: Record<string, BotSceneButtonConfig>;
  onButtonsChange?: (buttons: Record<string, BotSceneButtonConfig>) => void;
  groups?: BotReplyGroup[];
  onGroupsChange?: (groups: BotReplyGroup[]) => void;
  commandAliases?: BotCommandAliasMap;
  onCommandAliasesChange?: (aliases: BotCommandAliasMap) => void;
  adapterId?: BotAdapterId;
  adapterCaps?: BotAdapterCapabilities;
  privacyModeEnabled?: boolean;
  shopChats?: ShopBotChat[];
  onOpenChatsTab?: () => void;
  mode?: "full" | "global_defaults" | "single_chat";
  fallbackTemplates?: Readonly<Record<string, string>>;
  fallbackButtons?: Readonly<Record<string, BotSceneButtonConfig>>;
}) {
  const { t, locale } = useI18n();
  const merchant = useMerchant();
  const adapterCaps = adapterCapsProp ?? getBotAdapterCapabilities(adapterId);
  const privacyModeEnabled = privacyModeProp ?? merchant.privacyModeEnabled;
  const helpId = useId();
  const templateId = useId();
  const commands: ReadonlyArray<readonly [string, string]> = botReplyCommands;
  const catalog = botReplyTemplates;
  const [activeTab, setActiveTab] = useState<string>("__default__");
  const [command, setCommand] = useState<string>(commands[0]![0]);
  const [scene, setScene] = useState("bind.success");
  const group = mode === "full" && activeTab !== "__default__" ? groups.find((one) => one.id === activeTab) : undefined;
  const choices = catalog.filter(item => item.key.startsWith(`${command}.`));
  const definition = choices.find(item => item.key === scene) ?? choices[0]!;
  const activeTemplates = group ? group.templates : value;
  const activeButtons = group ? (group.buttons ?? {}) : buttons;
  const botDefaults = fallbackTemplates ?? value;
  const botDefaultButtons = fallbackButtons ?? buttons;
  const adapterDefault = defaultBotTemplateText(definition, adapterCaps.supportsMarkdown);
  const defaultTemplateText =
    group || mode === "single_chat"
      ? botDefaults[definition.key] || adapterDefault
      : adapterDefault;
  const text = activeTemplates[definition.key] ?? "";
  const hasCustom = !!text.trim();
  const error = botReplyTemplateError(definition.key, text);

  const changeGroup = (patch: Partial<BotReplyGroup>) => {
    if (!group || !onGroupsChange) return;
    onGroupsChange(groups.map((one) => (one.id === group.id ? { ...one, ...patch } : one)));
  };

  const addGroup = (next: BotReplyGroup) => {
    if (!onGroupsChange) return;
    onGroupsChange([...groups, next]);
    setActiveTab(next.id);
  };

  const changeTemplate = (nextText: string) => {
    const next = { ...activeTemplates };
    if (nextText.trim()) next[definition.key] = nextText;
    else delete next[definition.key];
    if (group) changeGroup({ templates: next });
    else onChange(next);
  };

  const changeSceneButton = (nextConfig: BotSceneButtonConfig | undefined) => {
    const next = { ...activeButtons };
    if (nextConfig) next[definition.key] = nextConfig;
    else delete next[definition.key];
    if (group) changeGroup({ buttons: next });
    else onButtonsChange?.(next);
  };

  const activeCatalogEntry = catalogByRuntimeKey.get(command);
  const activeAliasRule = activeCatalogEntry ? commandAliases[activeCatalogEntry.id] : undefined;
  const activeDisplayAlias = activeCatalogEntry
    ? botCommandDisplayLabel(activeCatalogEntry.id, commandAliases)
    : command;
  const hasAnyCustomDefaultAlias = BOT_COMMAND_CATALOG.some((entry) => !!commandAliases[entry.id]?.label?.trim());
  const activeArgsText = activeCatalogEntry?.args
    ? (locale === "en" ? activeCatalogEntry.args.en : activeCatalogEntry.args.zh)
    : "";
  const activeTargetToken =
    activeCatalogEntry?.target === "required"
      ? (locale === "en" ? "<@player>" : "<@玩家>")
      : activeCatalogEntry?.target === "optional"
        ? (locale === "en" ? "[@player]" : "[@玩家]")
        : "";
  const activeUsageParts = [`/${activeDisplayAlias}`];
  if (activeCatalogEntry?.target === "required" && activeTargetToken) {
    activeUsageParts.push(activeTargetToken);
  }
  if (activeArgsText) {
    activeUsageParts.push(activeArgsText);
  }
  if (activeCatalogEntry?.target === "optional" && activeTargetToken) {
    activeUsageParts.push(activeTargetToken);
  }
  const activeUsage = activeUsageParts.join(" ");

  const updateActiveAlias = (patch: { label?: string; aliases?: string[] }) => {
    if (!activeCatalogEntry || !onCommandAliasesChange) return;
    const nextMap: BotCommandAliasMap = { ...commandAliases };
    const merged = { ...(activeAliasRule ?? {}), ...patch };
    const cleanLabel = merged.label?.trim().replace(/^\/+/, "");
    const cleanAliases = (merged.aliases ?? [])
      .map((s) => s.trim().replace(/^\/+/, ""))
      .filter(Boolean);
    if (!cleanLabel && cleanAliases.length === 0) {
      delete nextMap[activeCatalogEntry.id];
    } else {
      nextMap[activeCatalogEntry.id] = {
        ...(cleanLabel ? { label: cleanLabel } : {}),
        ...(cleanAliases.length > 0 ? { aliases: cleanAliases } : {}),
      };
    }
    onCommandAliasesChange(nextMap);
  };

  const preview = renderBotReplyTemplate(
    definition.key,
    { [definition.key]: text || defaultTemplateText },
    botMessage(definition.text),
    definition.samples,
  );
  const presetBtn = `${button} !min-h-8 !px-3 !py-1 !text-xs`;
  const paneScroll = "sm:max-h-[calc(90dvh-14rem)] sm:overflow-y-auto";
  return (
    <section aria-label={t("命令回复")} className="grid gap-3">
      {mode === "global_defaults" && onCommandAliasesChange && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-ink/55">
            {t("设置当前 Bot 的命令别名与默认回复文案（留空使用系统默认）；单个群聊可在「群聊」标签页单独覆写，保存资源后生效。")}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className={`${button} !min-h-8 !rounded-xl !px-3 !py-1 !text-xs`}
              onClick={() => onCommandAliasesChange(applyChineseDefaultAliases(commandAliases))}
            >
              {t("默认别名批量设为中文")}
            </button>
            {hasAnyCustomDefaultAlias && (
              <button
                type="button"
                className={`${button} !min-h-8 !rounded-xl !px-3 !py-1 !text-xs text-ink/70`}
                onClick={() => onCommandAliasesChange(resetDefaultAliasesToEnglish(commandAliases))}
              >
                {t("恢复英文默认")}
              </button>
            )}
          </div>
        </div>
      )}
      {mode === "full" && onGroupsChange && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="admin-segmented flex flex-wrap items-center" role="tablist" aria-label={t("回复组")}>
            <button
              type="button"
              role="tab"
              aria-selected={!group}
              className="focus-ring admin-seg-btn !px-3 !py-1.5 !text-xs"
              onClick={() => setActiveTab("__default__")}
            >
              {t("默认模板")}
            </button>
            {groups.map((one) => {
              const role: BotReplyGroupRole = one.role ?? "player";
              return (
                <button
                  key={one.id}
                  type="button"
                  role="tab"
                  aria-selected={one.id === group?.id}
                  className="focus-ring admin-seg-btn inline-flex items-center gap-1.5 !px-3 !py-1.5 !text-xs"
                  onClick={() => setActiveTab(one.id)}
                >
                  <span>{one.name}</span>
                  {role === "admin" && (
                    <span className="rounded bg-mint/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-[#23815d] dark:text-emerald-400">
                      {t("管理")}
                    </span>
                  )}
                  {role === "disabled" && (
                    <span className="rounded bg-coral/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-coral">
                      {t("停用")}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <button type="button" className={`${button} !min-h-8 !px-3 !py-1 !text-xs`} onClick={() => addGroup(newReplyGroup(groups))}>
            {t("新建回复组")}
          </button>
          {!group && onCommandAliasesChange && (
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className={`${button} !min-h-8 !rounded-xl !px-3 !py-1 !text-xs`}
                onClick={() => onCommandAliasesChange(applyChineseDefaultAliases(commandAliases))}
              >
                {t("默认别名批量设为中文")}
              </button>
              {hasAnyCustomDefaultAlias && (
                <button
                  type="button"
                  className={`${button} !min-h-8 !rounded-xl !px-3 !py-1 !text-xs text-ink/70`}
                  onClick={() => onCommandAliasesChange(resetDefaultAliasesToEnglish(commandAliases))}
                >
                  {t("恢复英文默认")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {group ? (
        <div className="bill-entry !mb-0 grid gap-3 sm:grid-cols-2">
          <Field label="名称">
            <input
              className={input}
              maxLength={40}
              value={group.name}
              onChange={(e) => changeGroup({ name: e.target.value })}
            />
          </Field>
          <div className="flex flex-wrap items-end gap-2">
            <button
              type="button"
              className={`${button} !min-h-8 !px-3.5 !py-1 !text-xs`}
              onClick={() => addGroup({ ...structuredClone(group), id: newReplyGroup(groups).id, name: `${group.name}（副本）` })}
            >
              {t("复制")}
            </button>
            <button
              type="button"
              className={`${button} !min-h-8 !px-3.5 !py-1 !text-xs border-coral/25 text-coral hover:bg-coral/5`}
              onClick={() => {
                if (!onGroupsChange) return;
                const rest = groups.filter((one) => one.id !== group.id);
                onGroupsChange(rest);
                setActiveTab(rest[0]?.id ?? "__default__");
              }}
            >
              {t("删除")}
            </button>
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <span className="text-xs font-medium text-ink/70">{t("群聊角色")}</span>
            <div className="admin-segmented inline-flex flex-wrap items-center self-start" role="radiogroup" aria-label={t("群聊角色")}>
              {([
                ["player", "玩家群"],
                ["admin", "管理群"],
                ["disabled", "停用"],
              ] as const).map(([roleValue, roleLabel]) => {
                const currentRole: BotReplyGroupRole = group.role ?? "player";
                const selected = currentRole === roleValue;
                return (
                  <button
                    key={roleValue}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className="focus-ring admin-seg-btn !px-3 !py-1.5 !text-xs"
                    onClick={() =>
                      changeGroup({
                        role: roleValue,
                        ...(roleValue === "admin" && privacyModeEnabled ? { ignorePrivacyMode: true } : {}),
                      })
                    }
                  >
                    {t(roleLabel)}
                  </button>
                );
              })}
            </div>
            <p className="text-xs leading-relaxed text-ink/55">
              {(group.role ?? "player") === "admin"
                ? t("管理群会在 QQ 指令面板额外展示店员操作指令，回复中的玩家名称会附带 PRiSM ID；建议同时开启忽略隐私模式。")
                : (group.role ?? "player") === "disabled"
                  ? t("停用群会忽略这些群里的命令；若接入 QQ 官方机器人，对应的快捷指令面板也会隐藏。")
                  : adapterId === "qq_official"
                    ? t("玩家群仅展示玩家可用指令与面板（未配置回复组时，所有 QQ 群默认均按玩家群处理）。")
                    : t("玩家群按默认玩家权限执行命令。")}
            </p>
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <span className="text-xs font-medium text-ink/70">{t("适用群聊 / 私聊")}</span>
            <BotTargetPicker
              value={group.to}
              onChange={(to) => changeGroup({ to })}
              shopChats={shopChats}
              allowWildcard
              onOpenChatsTab={onOpenChatsTab}
            />
          </div>
          {(group.role ?? "player") !== "disabled" && (
            <label className="flex cursor-pointer items-start gap-2.5 text-sm sm:col-span-2">
              <input
                type="checkbox"
                role="switch"
                className="admin-switch mt-0.5 shrink-0"
                checked={!!group.ignorePrivacyMode}
                disabled={!privacyModeEnabled}
                onChange={(e) => changeGroup({ ignorePrivacyMode: e.target.checked })}
              />
              <span className="grid gap-0.5">
                <span>{t("忽略玩家隐私模式")}</span>
                {!privacyModeEnabled && <span className="text-xs text-ink/50">{t("（店铺未开启隐私模式）")}</span>}
              </span>
            </label>
          )}
        </div>
      ) : (
        mode === "full" && onGroupsChange && (
          <p className="text-xs leading-relaxed text-ink/55">
            {groups.length === 0
              ? t("未配置回复组时所有群聊与私聊均可触发命令（默认为玩家群）；新建回复组后可分别指定管理群、玩家群或停用群，并按群设置隐私模式例外。")
              : t("默认模板会作为各回复组未单独覆盖时的兜底文案。")}
          </p>
        )
      )}
      {group && (group.role ?? "player") === "disabled" ? (
        <div className="rounded-2xl border border-ink/10 bg-panel px-4 py-5 text-center text-xs text-ink/60">
          {t("该分组已设为「停用」，命中目标中的命令会被忽略，QQ 官方机器人的群快捷菜单也会隐藏。如需自定义文案或恢复响应，请切回「玩家群」或「管理群」。")}
        </div>
      ) : (
        <>
          {mode !== "global_defaults" && (
            <p className="text-xs leading-relaxed text-ink/55">
              {t(
                mode === "single_chat"
                  ? "仅覆盖当前群聊在此 Bot 下的回复（留空回退本 Bot 默认文案）；预览为示例数据，保存资源后生效。"
                  : "仅修改当前 Bot 的消息。留空使用系统默认；预览为示例数据，保存资源后生效。",
              )}
            </p>
          )}
          <div className="grid overflow-hidden rounded-2xl border border-ink/10 bg-panel sm:grid-cols-[16rem_minmax(0,1fr)] sm:items-stretch sm:divide-x sm:divide-ink/10">
        <nav aria-label={t("命令")} className={`grid content-start gap-1 p-2.5 ${paneScroll}`}>
          <div className="px-2.5 py-1 text-xs font-medium text-ink/50">{t("命令")}</div>
          {commands.map(([key, label]) => {
            const active = command === key;
            const entry = catalogByRuntimeKey.get(key);
            const aliasRule = entry ? commandAliases[entry.id] : undefined;
            const hasAliasCustom = !group && !!(aliasRule?.label || (aliasRule?.aliases?.length ?? 0) > 0);
            const customized =
              hasAliasCustom ||
              Object.keys(activeTemplates).some(k => k.startsWith(`${key}.`) && !!activeTemplates[k]?.trim());
            const displayAlias = entry ? botCommandDisplayLabel(entry.id, commandAliases) : key;
            const shortTitle = entry ? t(entry.shortDesc) : t(label);
            return (
              <button
                key={key}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setCommand(key);
                  const first = catalog.find(item => item.key.startsWith(`${key}.`));
                  if (first) setScene(first.key);
                }}
                className={`focus-ring flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-sm transition-colors ${
                  active ? "bg-mint/10 font-semibold text-ink" : "text-ink/70 hover:bg-ink/[0.04] hover:text-ink"
                }`}
              >
                <span className="truncate">{shortTitle}</span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {customized && <span className="size-1.5 rounded-full bg-mint" aria-label={t("已自定义")} />}
                  <code className="font-mono text-[11px] font-normal text-ink/50">/{displayAlias}</code>
                </span>
              </button>
            );
          })}
        </nav>
        <div className={`grid min-w-0 content-start gap-3.5 bg-ink/[0.01] p-4 ${paneScroll}`}>
          {activeCatalogEntry && (
            <div className="bill-entry !mb-0 grid gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-semibold text-ink">{t(activeCatalogEntry.shortDesc)}</div>
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-ink/10 bg-ink/[0.03] px-2 py-0.5 text-xs text-ink/60">
                  <span>{t("命令名")}</span>
                  <code className="font-mono font-medium text-ink/80">{activeCatalogEntry.id}</code>
                </span>
              </div>
              <p className="text-xs leading-relaxed text-ink/70">{t(activeCatalogEntry.fullDesc)}</p>
              <div className="grid gap-1">
                <span className="text-xs font-medium text-ink/55">{t("命令用法")}</span>
                <code className="rounded-lg border border-ink/10 bg-ink/[0.025] px-3 py-2 font-mono text-xs text-ink/85">
                  {activeUsage}
                </code>
                {(activeCatalogEntry.target || activeCatalogEntry.args) && (
                  <p className="text-[11px] leading-relaxed text-ink/50">
                    {activeCatalogEntry.target === "required"
                      ? t("需由店员 @ 指定目标玩家（须在「默认行为」开启「店员代为操作」）；<尖括号> 为必填，[方括号] 为可选。")
                      : activeCatalogEntry.target === "optional"
                        ? t("默认操作发送者本人；开启「店员代为操作」后，店员可附加 @玩家 代他人执行。<尖括号> 为必填，[方括号] 为可选。")
                        : t("<尖括号> 为必填参数，[方括号] 为可选参数。")}
                  </p>
                )}
              </div>
              {mode !== "single_chat" && !group && onCommandAliasesChange && (
                <div className="grid gap-2.5 border-t border-ink/[0.07] pt-3">
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <Field label="默认别名">
                      <input
                        className={input}
                        placeholder={activeCatalogEntry.defaultLabel}
                        maxLength={12}
                        value={activeAliasRule?.label ?? ""}
                        onChange={(e) => updateActiveAlias({ label: e.target.value })}
                      />
                    </Field>
                    <Field label="额外别名">
                      <input
                        className={input}
                        placeholder={t("用逗号分隔（如：签到, 上机）")}
                        value={(activeAliasRule?.aliases ?? []).join(", ")}
                        onChange={(e) =>
                          updateActiveAlias({
                            aliases: e.target.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
                          })
                        }
                      />
                    </Field>
                  </div>
                  <p className="text-xs leading-relaxed text-ink/55">
                    {t("所有展示位置均显示默认别名；命令名 {id} 不可修改且始终可用。", {
                      id: activeCatalogEntry.id,
                    })}
                    {activeCatalogEntry.builtinAliases.length > 0 &&
                      ` ${t("内置别名：{aliases}。", {
                        aliases: activeCatalogEntry.builtinAliases.join("、"),
                      })}`}
                    {activeCatalogEntry.playerMenu ? ` ${t("保存后可在「平台接入」同步到 QQ 指令面板。")}` : ""}
                  </p>
                </div>
              )}
            </div>
          )}
          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-ink/55">{t("回复场景")}</span>
            <div role="tablist" aria-label={t("回复场景")} className="admin-segmented inline-flex flex-wrap items-center">
              {choices.map(item => {
                const active = item.key === definition.key;
                const sceneCustom = !!activeTemplates[item.key]?.trim();
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setScene(item.key)}
                    className="focus-ring admin-seg-btn !px-3 !py-1.5 !text-xs"
                  >
                    <span>{t(item.label)}</span>
                    {sceneCustom && <span className="size-1.5 rounded-full bg-mint" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="bill-entry !mb-0 grid gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor={templateId} className="text-sm font-medium">{t("回复内容")}</label>
              <div className="flex flex-wrap items-center gap-1.5">
                <button type="button" className={presetBtn} onClick={() => changeTemplate(defaultTemplateText)}>{t("填入默认模板")}</button>
                <button type="button" className={presetBtn} onClick={() => changeTemplate("")}>{t("恢复默认")}</button>
              </div>
            </div>
            <textarea
              id={templateId}
              aria-label={t("回复内容")}
              key={`${group?.id ?? "default"}:${definition.key}`}
              className={`${input} min-h-32 font-mono font-normal`}
              maxLength={2000}
              value={text}
              placeholder={defaultTemplateText}
              aria-invalid={!!error}
              aria-describedby={helpId}
              onChange={event => changeTemplate(event.target.value)}
            />
            <div className="flex flex-wrap items-center gap-1.5">
              {Object.keys(definition.samples).map(variable => {
                const varLabel = definition.paramLabels?.[variable];
                return (
                  <button
                    key={variable}
                    type="button"
                    className="focus-ring rounded-lg border border-ink/15 bg-panel px-2 py-1 text-xs transition-colors hover:border-mint/50 hover:bg-mint/10"
                    onClick={() => changeTemplate(`${text || defaultTemplateText}{${variable}}`)}
                  >
                    <span className="font-mono">{`{${variable}}`}</span>
                    {varLabel && <span className="ml-1 text-ink/55">{t(varLabel)}</span>}
                  </button>
                );
              })}
            </div>
            <p id={helpId} className="text-xs text-ink/55">
              {t("点击变量按钮可插入变量。")}
              {adapterCaps.supportsMarkdown
                ? ` ${t("当前适配器支持 Markdown，默认使用 Markdown 模板。")}`
                : ` ${t("当前适配器默认使用纯文本模板（若写入 Markdown 符号将按原文发出）。")}`}
              {definition.required.length > 0 && ` ${t("必须保留：")}${definition.required.map(variable => `{${variable}}`).join("、")}`}
              {definition.requiredAnyOf && definition.requiredAnyOf.length > 0 && ` ${t("至少保留其一：")}${definition.requiredAnyOf.map(variable => `{${variable}}`).join(" / ")}`}
            </p>
            {error && <p role="alert" className="text-sm text-coral">{error}</p>}
          </div>
          <div className="bill-entry !mb-0 grid gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium">{t("回复预览")}</span>
              <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${
                hasCustom ? "bg-mint/15 text-[#23815d] dark:text-emerald-400" : "bg-ink/[0.06] text-ink/60"
              }`}>
                {t(hasCustom ? "已自定义" : adapterCaps.supportsMarkdown ? "默认 Markdown 模板" : "默认纯文本模板")}
              </span>
            </div>
            <div
              aria-label={t("回复预览")}
              className="whitespace-pre-wrap break-words rounded-xl border border-ink/10 bg-panel p-3.5 text-sm leading-relaxed text-ink/85"
            >
              {error ? t("请先修正模板") : botMessageText(preview)}
            </div>
          </div>
          {!definition.isSubTemplate && (
            <BotButtonEditor
              adapterCaps={adapterCaps}
              value={activeButtons[definition.key]}
              onChange={changeSceneButton}
              inheritedFromBot={(!!group && !group.buttons?.[definition.key] && !!buttons[definition.key]) || (mode === "single_chat" && !activeButtons[definition.key] && !!botDefaultButtons[definition.key])}
              contextVars={Object.keys(definition.samples).map((key) => ({
                key,
                label: definition.paramLabels?.[key],
              }))}
              commandAliases={commandAliases}
            />
          )}
        </div>
      </div>
        </>
      )}
    </section>
  );
}
