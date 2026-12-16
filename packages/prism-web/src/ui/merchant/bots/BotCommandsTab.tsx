import { useEffect, useMemo, useRef, useState } from "react";
import { Languages, Plus, RotateCcw, Search, X } from "lucide-react";
import {
  BOT_COMMAND_CATALOG,
  botCommandDisplayLabel,
  botReplyTemplates,
  botV2UsesMarkdownDefaults,
  defaultBotTemplateText,
  type BotCommandAliasRule,
  type BotCommandCatalogEntry,
  type BotCommandId,
  type BotConfigV2,
  type BotSceneButtonConfig,
} from "@prism/core";
import type { ShopBotChat } from "../../../api";
import { useI18n } from "../../../i18n";
import { BotButtonEditor } from "./BotButtonEditor";
import { Field, button, buttonQuiet, input } from "../shared";
import { buildChatLabelMap, effectiveBotAdapterCapabilities } from "./bot-studio-shared";

const COMMAND_GROUPS: ReadonlyArray<{
  id: string;
  label: string;
  match: (entry: BotCommandCatalogEntry) => boolean;
}> = [
  {
    id: "player",
    label: "玩家查询与自助",
    match: (e) => !e.staffOnly && ["login", "logout", "billing", "wallet", "items", "history", "list", "show", "bind", "redeem", "lock"].includes(e.id),
  },
  {
    id: "device",
    label: "机台、桌游与小卖铺",
    match: (e) => !e.staffOnly,
  },
  {
    id: "staff",
    label: "店员管理",
    match: (e) => Boolean(e.staffOnly),
  },
];

export type BotCommandsTabProps = {
  config: BotConfigV2;
  chats: readonly ShopBotChat[];
  remarks: Record<string, string>;
  canWrite: boolean;
  onChangeConfig: (next: BotConfigV2) => void;
};

export function BotCommandsTab({
  config,
  chats,
  remarks,
  canWrite,
  onChangeConfig,
}: BotCommandsTabProps) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const [selectedCmdId, setSelectedCmdId] = useState<BotCommandId>(BOT_COMMAND_CATALOG[0]!.id);
  const [scope, setScope] = useState<string>("__default__");
  const [pendingScope, setPendingScope] = useState<string | null>(null);
  const [addingScope, setAddingScope] = useState(false);

  const aliases = config.commands.aliases ?? {};
  const serializedSelectedAliases = (aliases[selectedCmdId]?.aliases ?? []).join(", ");
  const [aliasesInput, setAliasesInput] = useState<string>(serializedSelectedAliases);
  const prevCmdIdRef = useRef<BotCommandId>(selectedCmdId);
  useEffect(() => {
    if (prevCmdIdRef.current !== selectedCmdId) {
      prevCmdIdRef.current = selectedCmdId;
      setAliasesInput(serializedSelectedAliases);
      return;
    }
    setAliasesInput((prev) => {
      const normalizedPrev = prev
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .join(", ");
      return normalizedPrev === serializedSelectedAliases ? prev : serializedSelectedAliases;
    });
  }, [selectedCmdId, serializedSelectedAliases]);

  const adapterCaps = useMemo(
    () => effectiveBotAdapterCapabilities(config),
    [config],
  );
  const useMarkdown = botV2UsesMarkdownDefaults(config);

  const chatList = useMemo(
    () =>
      buildChatLabelMap(chats, remarks, [
        ...Object.keys(config.access.chats),
        ...Object.keys(config.commands.chatOverrides ?? {}),
      ]),
    [chats, config.access.chats, config.commands.chatOverrides, remarks],
  );

  const chatLabel = (channel: string) =>
    chatList.find((c) => c.channel === channel)?.label ?? channel;

  const selectedCmd = useMemo(
    () => BOT_COMMAND_CATALOG.find((c) => c.id === selectedCmdId) ?? BOT_COMMAND_CATALOG[0]!,
    [selectedCmdId],
  );

  const scenesForSelected = useMemo(() => {
    const prefix = `${selectedCmd.runtimeKey}.`;
    return botReplyTemplates.filter((tpl) => tpl.key.startsWith(prefix));
  }, [selectedCmd.runtimeKey]);

  const sceneKeysForCmd = (cmd: BotCommandCatalogEntry) => {
    const prefix = `${cmd.runtimeKey}.`;
    return botReplyTemplates.filter((tpl) => tpl.key.startsWith(prefix)).map((tpl) => tpl.key);
  };

  // Chats that have customized any template or button for the selected command
  const customizedChannelsForSelected = useMemo(() => {
    const keys = new Set(scenesForSelected.map((s) => s.key));
    const overrides = config.commands.chatOverrides ?? {};
    const matched: string[] = [];
    for (const [ch, ov] of Object.entries(overrides)) {
      const hasTpl = Object.keys(ov.templates ?? {}).some((k) => keys.has(k));
      const hasBtn = Object.keys(ov.buttons ?? {}).some((k) => keys.has(k));
      if (hasTpl || hasBtn) matched.push(ch);
    }
    return matched;
  }, [config.commands.chatOverrides, scenesForSelected]);

  const activeScope =
    scope === "__default__" ||
    scope === pendingScope ||
    customizedChannelsForSelected.includes(scope) ||
    Boolean(config.commands.chatOverrides?.[scope])
      ? scope
      : "__default__";

  const updateCommands = (patch: Partial<BotConfigV2["commands"]>) => {
    onChangeConfig({
      ...config,
      commands: {
        ...config.commands,
        ...patch,
      },
    });
  };

  const updateAliasRule = (cmdId: BotCommandId, rule: BotCommandAliasRule | null) => {
    const nextAliases = { ...(config.commands.aliases ?? {}) };
    if (!rule || (!rule.label?.trim() && !(rule.aliases?.length))) {
      delete nextAliases[cmdId];
    } else {
      nextAliases[cmdId] = {
        ...(rule.label?.trim() ? { label: rule.label.trim() } : {}),
        ...(rule.aliases?.length ? { aliases: rule.aliases } : {}),
      };
    }
    const nextCmds = { ...config.commands };
    if (Object.keys(nextAliases).length) nextCmds.aliases = nextAliases;
    else delete nextCmds.aliases;
    onChangeConfig({ ...config, commands: nextCmds });
  };

  const applyAllChineseAliases = () => {
    const nextAliases: Record<string, BotCommandAliasRule> = {};
    for (const cmd of BOT_COMMAND_CATALOG) {
      const existing = aliases[cmd.id];
      nextAliases[cmd.id] = {
        ...(existing?.aliases?.length ? { aliases: existing.aliases } : {}),
        label: cmd.zhDefaultAlias,
      };
    }
    updateCommands({ aliases: nextAliases });
  };

  const resetAllAliases = () => {
    const nextCmds = { ...config.commands };
    delete nextCmds.aliases;
    onChangeConfig({ ...config, commands: nextCmds });
  };

  const setSceneTemplate = (sceneKey: string, text: string) => {
    if (activeScope === "__default__") {
      const nextTemplates = { ...config.commands.defaultTemplates };
      if (text.trim()) nextTemplates[sceneKey] = text;
      else delete nextTemplates[sceneKey];
      updateCommands({ defaultTemplates: nextTemplates });
      return;
    }
    const prevOverrides = config.commands.chatOverrides ?? {};
    const prevCh = prevOverrides[activeScope] ?? {};
    const nextTemplates = { ...(prevCh.templates ?? {}) };
    if (text.trim()) nextTemplates[sceneKey] = text;
    else delete nextTemplates[sceneKey];
    const nextCh = { ...prevCh };
    if (Object.keys(nextTemplates).length) nextCh.templates = nextTemplates;
    else delete nextCh.templates;
    const nextOverrides = { ...prevOverrides };
    if (Object.keys(nextCh).length) nextOverrides[activeScope] = nextCh;
    else delete nextOverrides[activeScope];
    const nextCmds = { ...config.commands };
    if (Object.keys(nextOverrides).length) nextCmds.chatOverrides = nextOverrides;
    else delete nextCmds.chatOverrides;
    onChangeConfig({ ...config, commands: nextCmds });
  };

  const setSceneButton = (sceneKey: string, btn: BotSceneButtonConfig | undefined) => {
    if (activeScope === "__default__") {
      const nextButtons = { ...(config.commands.defaultButtons ?? {}) };
      if (btn) nextButtons[sceneKey] = btn;
      else delete nextButtons[sceneKey];
      const nextCmds = { ...config.commands };
      if (Object.keys(nextButtons).length) nextCmds.defaultButtons = nextButtons;
      else delete nextCmds.defaultButtons;
      onChangeConfig({ ...config, commands: nextCmds });
      return;
    }
    const prevOverrides = config.commands.chatOverrides ?? {};
    const prevCh = prevOverrides[activeScope] ?? {};
    const nextButtons = { ...(prevCh.buttons ?? {}) };
    if (btn) nextButtons[sceneKey] = btn;
    else delete nextButtons[sceneKey];
    const nextCh = { ...prevCh };
    if (Object.keys(nextButtons).length) nextCh.buttons = nextButtons;
    else delete nextCh.buttons;
    const nextOverrides = { ...prevOverrides };
    if (Object.keys(nextCh).length) nextOverrides[activeScope] = nextCh;
    else delete nextOverrides[activeScope];
    const nextCmds = { ...config.commands };
    if (Object.keys(nextOverrides).length) nextCmds.chatOverrides = nextOverrides;
    else delete nextCmds.chatOverrides;
    onChangeConfig({ ...config, commands: nextCmds });
  };

  const clearChannelOverridesForSelected = (channel: string) => {
    const keys = new Set(scenesForSelected.map((s) => s.key));
    const prevOverrides = config.commands.chatOverrides ?? {};
    const prevCh = prevOverrides[channel];
    if (!prevCh) return;
    const nextTemplates = Object.fromEntries(
      Object.entries(prevCh.templates ?? {}).filter(([k]) => !keys.has(k)),
    );
    const nextButtons = Object.fromEntries(
      Object.entries(prevCh.buttons ?? {}).filter(([k]) => !keys.has(k)),
    );
    const nextOverrides = { ...prevOverrides };
    if (Object.keys(nextTemplates).length || Object.keys(nextButtons).length) {
      nextOverrides[channel] = {
        ...(Object.keys(nextTemplates).length ? { templates: nextTemplates } : {}),
        ...(Object.keys(nextButtons).length ? { buttons: nextButtons } : {}),
      };
    } else {
      delete nextOverrides[channel];
    }
    const nextCmds = { ...config.commands };
    if (Object.keys(nextOverrides).length) nextCmds.chatOverrides = nextOverrides;
    else delete nextCmds.chatOverrides;
    onChangeConfig({ ...config, commands: nextCmds });
    if (pendingScope === channel) setPendingScope(null);
    if (scope === channel) setScope("__default__");
  };

  const filteredGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    const seen = new Set<string>();
    return COMMAND_GROUPS.map((grp) => {
      const items = BOT_COMMAND_CATALOG.filter((cmd) => {
        if (seen.has(cmd.id)) return false;
        if (!grp.match(cmd)) return false;
        seen.add(cmd.id);
        if (!q) return true;
        const label = botCommandDisplayLabel(cmd.id, aliases).toLowerCase();
        return (
          cmd.id.toLowerCase().includes(q) ||
          label.includes(q) ||
          cmd.shortDesc.toLowerCase().includes(q)
        );
      });
      return { ...grp, items };
    }).filter((g) => g.items.length > 0);
  }, [aliases, search]);

  const currentRule = aliases[selectedCmd.id];
  const currentTemplates =
    activeScope === "__default__"
      ? config.commands.defaultTemplates
      : (config.commands.chatOverrides?.[activeScope]?.templates ?? {});
  const currentButtons =
    activeScope === "__default__"
      ? (config.commands.defaultButtons ?? {})
      : (config.commands.chatOverrides?.[activeScope]?.buttons ?? {});

  const addableScopeChats = chatList.filter(
    (c) => !customizedChannelsForSelected.includes(c.channel) && c.channel !== activeScope,
  );

  return (
    <div className="grid gap-5">
      {/* Top Command Aliases & Read-Only Notice Bar (Pure Command Definition, Zero Permissions) */}
      <section className="admin-card grid gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-[15px] font-semibold text-ink">{t("指令定义、别名与默认提示")}</h2>
            <p className="mt-0.5 text-xs text-ink/55">
              {t("本页只管理指令名称、别名与回复文案/按钮；各群的命令开放权限（所有人 / 仅店员 / 停用）请在「群聊与权限」设置。")}
            </p>
          </div>
          {canWrite && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={`${button} !min-h-8 !text-xs`}
                onClick={applyAllChineseAliases}
              >
                <Languages size={13} />
                {t("一键切换中文指令")}
              </button>
              {Object.keys(aliases).length > 0 && (
                <button
                  type="button"
                  className={`${buttonQuiet} !min-h-8 !text-xs`}
                  onClick={resetAllAliases}
                >
                  <RotateCcw size={13} />
                  {t("恢复默认英文")}
                </button>
              )}
            </div>
          )}
        </div>

        <Field label={t("只读限制提示文案")}>
          <input
            type="text"
            disabled={!canWrite}
            value={config.commands.readOnlyNotice ?? ""}
            placeholder={t("请扫描店内二维码或碰 NFC，在网页或 App Clip 里入场、结账和操作设备。")}
            onChange={(e) => {
              const nextCmds = { ...config.commands };
              if (e.target.value.trim()) nextCmds.readOnlyNotice = e.target.value;
              else delete nextCmds.readOnlyNotice;
              onChangeConfig({ ...config, commands: nextCmds });
            }}
            className={`${input} !min-h-9 !text-xs`}
          />
          <p className="mt-1 text-[11px] text-ink/50">
            {t("当普通玩家在只读群或遇到设为「仅店员」的写操作命令时，机器人回复此提示并附带店铺网页入口")}
          </p>
        </Field>
      </section>

      {/* Command-Centric 2-Column Workspace */}
      <div className="grid gap-5 lg:grid-cols-[270px_minmax(0,1fr)]">
        {/* Left Command Catalog List */}
        <aside className="admin-card flex max-h-[720px] flex-col overflow-hidden">
          <div className="border-b border-ink/8 p-3">
            <div className="relative">
              <Search
                size={14}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink/40"
              />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("搜索命令名称或说明…")}
                className={`${input} !min-h-8 !rounded-full !pl-8 !text-xs`}
              />
            </div>
          </div>
          <div className="flex-1 space-y-3 overflow-y-auto p-2.5">
            {filteredGroups.map((grp) => (
              <div key={grp.id}>
                <div className="px-2 pb-1 text-[11px] font-semibold text-ink/45">
                  {t(grp.label)}
                </div>
                <div className="grid gap-0.5">
                  {grp.items.map((cmd) => {
                    const active = cmd.id === selectedCmd.id;
                    const display = botCommandDisplayLabel(cmd.id, aliases);
                    const hasAlias = Boolean(aliases[cmd.id]);
                    const keys = sceneKeysForCmd(cmd);
                    const hasCustomTpl =
                      keys.some((k) => Boolean(config.commands.defaultTemplates[k]?.trim())) ||
                      Object.values(config.commands.chatOverrides ?? {}).some((ov) =>
                        keys.some((k) => Boolean(ov.templates?.[k]?.trim())),
                      );
                    return (
                      <button
                        key={cmd.id}
                        type="button"
                        onClick={() => {
                          setSelectedCmdId(cmd.id);
                          setPendingScope(null);
                          setScope("__default__");
                          setAddingScope(false);
                        }}
                        className={`flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors ${
                          active ? "bg-ink/[0.06] text-ink" : "text-ink/75 hover:bg-ink/[0.03]"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="truncate font-mono text-[12.5px] font-semibold">
                            /{display}
                          </div>
                          <div className="truncate text-[11px] text-ink/50">{cmd.shortDesc}</div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {hasAlias && (
                            <span
                              className="size-1.5 rounded-full bg-amber-500"
                              title={t("已自定义别名")}
                            />
                          )}
                          {hasCustomTpl && (
                            <span
                              className="size-1.5 rounded-full bg-sky-500"
                              title={t("已自定义文案")}
                            />
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </aside>

        {/* Right Command Detail Editor */}
        <div className="grid gap-4 self-start">
          {/* Alias & Per-Chat Disable Card */}
          <section className="admin-card space-y-4 p-5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-2">
                  <code className="rounded-lg bg-ink/[0.06] px-2 py-0.5 font-mono text-sm font-bold text-ink">
                    /{botCommandDisplayLabel(selectedCmd.id, aliases)}
                  </code>
                  <span className="font-mono text-xs text-ink/45">ID: {selectedCmd.id}</span>
                  {selectedCmd.staffOnly && (
                    <span className="rounded-full bg-sky-500/12 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300">
                      {t("店员专用")}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs text-ink/60">{selectedCmd.fullDesc}</p>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t("主显示指令名")}>
                <input
                  type="text"
                  disabled={!canWrite}
                  value={currentRule?.label ?? ""}
                  placeholder={selectedCmd.defaultLabel}
                  onChange={(e) =>
                    updateAliasRule(selectedCmd.id, {
                      ...(currentRule ?? {}),
                      label: e.target.value,
                    })
                  }
                  className={`${input} !min-h-9 !font-mono !text-xs`}
                />
                <p className="mt-1 text-[11px] text-ink/50">
                  {`${t("默认")}：${selectedCmd.defaultLabel} · ${t("中文建议")}：${selectedCmd.zhDefaultAlias}`}
                </p>
              </Field>
              <Field label={t("附加触发别名（逗号分隔）")}>
                <input
                  type="text"
                  disabled={!canWrite}
                  value={aliasesInput}
                  placeholder={selectedCmd.zhDefaultAlias}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setAliasesInput(raw);
                    const list = raw
                      .split(/[,，\s]+/)
                      .map((s) => s.trim())
                      .filter(Boolean);
                    updateAliasRule(selectedCmd.id, {
                      ...(currentRule ?? {}),
                      aliases: list,
                    });
                  }}
                  onBlur={() => setAliasesInput((currentRule?.aliases ?? []).join(", "))}
                  className={`${input} !min-h-9 !text-xs`}
                />
                <p className="mt-1 text-[11px] text-ink/50">{t("输入任一别名都可触发此命令")}</p>
              </Field>
            </div>
          </section>

          {/* Replies & Buttons Card with Inline Scope Switcher */}
          <section className="admin-card p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-[14px] font-semibold text-ink">{t("回复文案与按钮")}</h3>
                <p className="mt-0.5 text-xs text-ink/50">
                  {t("默认所有群聊使用「默认文案」；如需让个别群聊使用专属回复，点击右侧切换作用域单独定制。")}
                </p>
              </div>
            </div>

            {/* Scope Switcher Bar */}
            <div className="mt-3 flex flex-wrap items-center gap-1.5 border-b border-ink/8 pb-3">
              <button
                type="button"
                onClick={() => {
                  setPendingScope(null);
                  setScope("__default__");
                }}
                className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  activeScope === "__default__"
                    ? "border-ink bg-ink text-white"
                    : "border-ink/15 bg-panel text-ink/70 hover:border-ink/30"
                }`}
              >
                {t("默认文案")}
              </button>

              {[
                ...new Set([
                  ...customizedChannelsForSelected,
                  ...(pendingScope ? [pendingScope] : []),
                  ...(activeScope !== "__default__" ? [activeScope] : []),
                ]),
              ].map(
                (ch) => {
                  const isCurrent = activeScope === ch;
                  return (
                    <div
                      key={ch}
                      className={`inline-flex items-center gap-1 rounded-full border pl-3 pr-1.5 py-1 text-xs font-medium transition-colors ${
                        isCurrent
                          ? "border-sky-600 bg-sky-600 text-white"
                          : "border-sky-500/30 bg-sky-500/10 text-sky-800 dark:text-sky-200"
                      }`}
                    >
                      <button type="button" onClick={() => setScope(ch)}>
                        {chatLabel(ch)}
                      </button>
                      {canWrite && (
                        <button
                          type="button"
                          title={t("清除此群定制，恢复跟随默认")}
                          onClick={() => clearChannelOverridesForSelected(ch)}
                          className="rounded-full p-0.5 opacity-75 hover:opacity-100"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                  );
                },
              )}

              {canWrite && addableScopeChats.length > 0 && (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setAddingScope((v) => !v)}
                    className="inline-flex items-center gap-1 rounded-full border border-dashed border-ink/25 px-2.5 py-1 text-xs text-ink/60 hover:border-ink/45 hover:text-ink"
                  >
                    <Plus size={12} />
                    {t("为指定群定制文案")}
                  </button>
                  {addingScope && (
                    <div className="absolute left-0 top-9 z-20 w-56 rounded-xl border border-ink/12 bg-panel p-1.5 shadow-lg">
                      {addableScopeChats.map((c) => (
                        <button
                          key={c.channel}
                          type="button"
                          onClick={() => {
                            setPendingScope(c.channel);
                            setScope(c.channel);
                            setAddingScope(false);
                          }}
                          className="block w-full truncate rounded-lg px-2.5 py-1.5 text-left text-xs text-ink/80 hover:bg-ink/[0.05]"
                        >
                          {c.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {scenesForSelected.length === 0 ? (
              <p className="mt-4 text-xs text-ink/45">{t("此命令使用内置固定回复格式，无需额外模板配置。")}</p>
            ) : (
              <div className="mt-4 space-y-4">
                {scenesForSelected.map((scene) => {
                  const val = currentTemplates[scene.key] ?? "";
                  const defaultFallback =
                    activeScope === "__default__"
                      ? defaultBotTemplateText(scene, useMarkdown)
                      : config.commands.defaultTemplates[scene.key]?.trim() ||
                        defaultBotTemplateText(scene, useMarkdown);
                  return (
                    <div
                      key={scene.key}
                      className="space-y-2 rounded-2xl border border-ink/10 bg-ink/[0.015] p-3.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="text-[13px] font-semibold text-ink">{scene.label}</span>
                          <code className="ml-2 font-mono text-[11px] text-ink/40">{scene.key}</code>
                        </div>
                        {val && canWrite && (
                          <button
                            type="button"
                            className="text-xs text-ink/50 hover:text-ink"
                            onClick={() => setSceneTemplate(scene.key, "")}
                          >
                            {activeScope === "__default__" ? t("恢复内置默认") : t("恢复跟随默认")}
                          </button>
                        )}
                      </div>
                      <textarea
                        rows={2}
                        disabled={!canWrite}
                        value={val}
                        placeholder={defaultFallback}
                        onChange={(e) => setSceneTemplate(scene.key, e.target.value)}
                        className={`${input} !min-h-[64px] !font-mono !text-xs`}
                      />
                      <div className="flex flex-wrap gap-1">
                        {Object.keys(scene.samples).map((varName) => (
                          <button
                            key={varName}
                            type="button"
                            disabled={!canWrite}
                            title={scene.paramLabels?.[varName] ?? varName}
                            onClick={() =>
                              setSceneTemplate(scene.key, `${val || defaultFallback}{${varName}}`)
                            }
                            className="rounded-md border border-ink/12 bg-panel px-1.5 py-0.5 font-mono text-[11px] text-ink/65 hover:border-ink/30"
                          >
                            {`{${varName}}`}
                          </button>
                        ))}
                      </div>
                      {!scene.isSubTemplate &&
                        (adapterCaps.buttons.supported || config.connection.adapter === "qq_official") && (
                          <div className="border-t border-ink/8 pt-2.5">
                            <BotButtonEditor
                              adapterCaps={adapterCaps}
                              value={currentButtons[scene.key]}
                              contextVars={Object.keys(scene.samples).map((key) => ({
                                key,
                                label: scene.paramLabels?.[key],
                              }))}
                              commandAliases={aliases}
                              disabled={!canWrite}
                              inheritedFromBot={
                                activeScope !== "__default__" &&
                                !currentButtons[scene.key] &&
                                Boolean(config.commands.defaultButtons?.[scene.key])
                              }
                              onChange={(nextBtn) => setSceneButton(scene.key, nextBtn)}
                            />
                          </div>
                        )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
