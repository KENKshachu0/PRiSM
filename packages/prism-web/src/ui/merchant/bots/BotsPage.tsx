import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  Bot,
  Check,
  Copy,
  Download,
  MessageSquare,
  Plug,
  Plus,
  RotateCcw,
  Save,
  Terminal,
  Upload,
  X,
} from "lucide-react";
import {
  createDefaultBotConfigV2,
  type BotAdapterId,
  type BotConfigV2,
  type PricingConfig,
} from "@prism/core";
import {
  Api,
  type MerchantBot,
  type Resource,
  type ResourceGroup,
  type ShopBotChat,
  type ShopBotChatConfig,
  type ShopBotPrivateCandidate,
} from "../../../api";
import { useI18n } from "../../../i18n";
import {
  Field,
  Modal,
  State,
  button,
  buttonQuiet,
  input,
  primary,
  useMerchant,
  useStaffApi,
} from "../shared";
import { resourceCapabilities } from "../resource-capabilities";
import { BotAccessTab } from "./BotAccessTab";
import { BotBroadcastsTab } from "./BotBroadcastsTab";
import { BotCommandsTab } from "./BotCommandsTab";
import { BotSetupTab } from "./BotSetupTab";

type StudioTab = "access" | "broadcasts" | "commands" | "setup";

function botStatusMeta(bot: MerchantBot): { label: string; dot: string } {
  if (!bot.enabled) return { label: "已停用", dot: "bg-ink/25" };
  if (bot.adapter === "qq_official") {
    if (!bot.config.connection.qqOfficial?.appId || !bot.hasQqOfficialSecret) {
      return { label: "待配置凭据", dot: "bg-amber-500" };
    }
    return bot.qqOfficialLastWebhookAt
      ? { label: "QQ 回调正常", dot: "bg-emerald-500" }
      : { label: "QQ 就绪", dot: "bg-sky-500" };
  }
  if (!bot.hasBotToken) return { label: "未签发密钥", dot: "bg-amber-500" };
  if (bot.botOnline === true) return { label: "Koishi 在线", dot: "bg-emerald-500" };
  if (bot.botOnline === false) return { label: "Koishi 离线", dot: "bg-ink/35" };
  return { label: "Koishi 已就绪", dot: "bg-sky-500" };
}

export function BotsPage() {
  const { t } = useI18n();
  const { shopId, can } = useMerchant();
  const staffApi = useStaffApi();
  const canWrite = can("resources.manage");

  const [bots, setBots] = useState<MerchantBot[] | null>(null);
  const [selectedBotId, setSelectedBotId] = useState<string>("");
  const [activeTab, setActiveTab] = useState<StudioTab>("access");
  const [doors, setDoors] = useState<Resource[]>([]);
  const [resourceGroups, setResourceGroups] = useState<ResourceGroup[]>([]);
  const [pricingPlans, setPricingPlans] = useState<PricingConfig[]>([]);
  const [chats, setChats] = useState<ShopBotChat[]>([]);
  const [privateCandidates, setPrivateCandidates] = useState<ShopBotPrivateCandidate[]>([]);
  const [baseRemarks, setBaseRemarks] = useState<Record<string, string>>({});
  const [remarksDraft, setRemarksDraft] = useState<Record<string, string>>({});
  const [allShopChatRemarks, setAllShopChatRemarks] = useState<ShopBotChatConfig[]>([]);

  const [nameDraft, setNameDraft] = useState("");
  const [enabledDraft, setEnabledDraft] = useState(true);
  const [configDraft, setConfigDraft] = useState<BotConfigV2>(() => createDefaultBotConfigV2());
  const [qqSecretDraft, setQqSecretDraft] = useState("");
  const [clearQqSecret, setClearQqSecret] = useState(false);

  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [syncingPanels, setSyncingPanels] = useState(false);
  const [syncResult, setSyncResult] = useState("");
  const [testingQqConnection, setTestingQqConnection] = useState(false);
  const [qqTestResult, setQqTestResult] = useState("");
  const [rotatingToken, setRotatingToken] = useState(false);
  const [issuedTokenBanner, setIssuedTokenBanner] = useState<{ botName: string; token: string } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createAdapter, setCreateAdapter] = useState<BotAdapterId>("qq_official");
  const [createAppId, setCreateAppId] = useState("");
  const [createAppSecret, setCreateAppSecret] = useState("");
  const [creating, setCreating] = useState(false);

  const importInputRef = useRef<HTMLInputElement | null>(null);
  const hydratedBotIdRef = useRef<string | null>(null);

  const activeBot = useMemo(
    () => (bots ?? []).find((b) => b.id === selectedBotId) ?? bots?.[0] ?? null,
    [bots, selectedBotId],
  );

  const hydrateDraftFromBot = useCallback((bot: MerchantBot) => {
    setNameDraft(bot.name);
    setEnabledDraft(bot.enabled);
    setConfigDraft(structuredClone(bot.config));
    setQqSecretDraft("");
    setClearQqSecret(false);
    setSyncResult("");
    setQqTestResult("");
  }, []);

  const loadShopData = useCallback(async () => {
    setError("");
    const [botsRes, machinesRes, groupsRes, plansRes] = await Promise.all([
      Api.bots(shopId),
      Api.machines(shopId).catch(() => ({ machines: [] as Resource[] })),
      Api.resourceGroups(shopId).catch(() => ({ resourceGroups: [] as ResourceGroup[] })),
      staffApi<{ pricingConfigs: PricingConfig[] }>("pricing-configs").catch(() => ({
        pricingConfigs: [] as PricingConfig[],
      })),
    ]);
    setBots(botsRes.bots);
    setDoors(machinesRes.machines.filter((m) => resourceCapabilities(m).door));
    setResourceGroups(groupsRes.resourceGroups);
    setPricingPlans(plansRes.pricingConfigs);
    setSelectedBotId((prev) => {
      if (prev && botsRes.bots.some((b) => b.id === prev)) return prev;
      return botsRes.bots[0]?.id ?? "";
    });
  }, [shopId, staffApi]);

  const loadChatsForBot = useCallback(async (botId: string) => {
    if (!botId) {
      setChats([]);
      setPrivateCandidates([]);
      setBaseRemarks({});
      setRemarksDraft({});
      setAllShopChatRemarks([]);
      return;
    }
    try {
      const dir = await Api.botChatsForBot(botId);
      setChats(dir.chats);
      setPrivateCandidates(dir.privateCandidates ?? []);
      setAllShopChatRemarks(dir.settings.chats);
      const map: Record<string, string> = {};
      for (const c of dir.settings.chats) {
        if (c.name) map[c.channel] = c.name;
      }
      setBaseRemarks(map);
      setRemarksDraft(map);
    } catch {
      setChats([]);
      setPrivateCandidates([]);
    }
  }, []);

  useEffect(() => {
    loadShopData().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [loadShopData]);

  useEffect(() => {
    if (!activeBot) {
      hydratedBotIdRef.current = null;
      return;
    }
    if (hydratedBotIdRef.current !== activeBot.id) {
      hydratedBotIdRef.current = activeBot.id;
      hydrateDraftFromBot(activeBot);
      void loadChatsForBot(activeBot.id);
    }
  }, [activeBot, hydrateDraftFromBot, loadChatsForBot]);

  const remarksDirty = useMemo(() => {
    const keys = new Set([...Object.keys(baseRemarks), ...Object.keys(remarksDraft)]);
    for (const k of keys) {
      if ((baseRemarks[k] ?? "").trim() !== (remarksDraft[k] ?? "").trim()) return true;
    }
    return false;
  }, [baseRemarks, remarksDraft]);

  const isDirty = useMemo(() => {
    if (!activeBot) return false;
    if (nameDraft.trim() !== activeBot.name) return true;
    if (enabledDraft !== activeBot.enabled) return true;
    if (qqSecretDraft.trim().length > 0 || clearQqSecret) return true;
    if (remarksDirty) return true;
    return JSON.stringify(configDraft) !== JSON.stringify(activeBot.config);
  }, [activeBot, nameDraft, enabledDraft, qqSecretDraft, clearQqSecret, remarksDirty, configDraft]);

  const handleSave = async () => {
    if (!activeBot || !canWrite) return;
    if (!nameDraft.trim()) {
      setError(t("请填写机器人名称"));
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const res = await Api.updateBot(activeBot.id, {
        name: nameDraft.trim(),
        enabled: enabledDraft,
        adapter: configDraft.connection.adapter,
        config: configDraft,
        ...(qqSecretDraft.trim() ? { qqOfficialSecret: qqSecretDraft.trim() } : {}),
        ...(clearQqSecret ? { clearQqOfficialSecret: true } : {}),
      });
      setBots((prev) =>
        (prev ?? []).map((b) => (b.id === res.bot.id ? res.bot : b)),
      );
      hydratedBotIdRef.current = res.bot.id;
      hydrateDraftFromBot(res.bot);
      if (remarksDirty) {
        const merged = new Map<string, string>();
        for (const item of allShopChatRemarks) {
          if (item.name?.trim()) merged.set(item.channel, item.name.trim());
        }
        for (const [ch, name] of Object.entries(remarksDraft)) {
          if (name.trim()) merged.set(ch, name.trim());
          else merged.delete(ch);
        }
        const nextList: ShopBotChatConfig[] = [...merged.entries()].map(([channel, name]) => ({
          channel,
          name,
        }));
        const dir = await Api.saveBotChatsForBot(shopId, activeBot.id, nextList);
        setChats(dir.chats);
        setPrivateCandidates(dir.privateCandidates ?? []);
        setAllShopChatRemarks(dir.settings.chats);
        const map: Record<string, string> = {};
        for (const c of dir.settings.chats) {
          if (c.name) map[c.channel] = c.name;
        }
        setBaseRemarks(map);
        setRemarksDraft(map);
      }
      if (res.botToken) {
        setIssuedTokenBanner({ botName: res.bot.name, token: res.botToken });
      }
      setNotice(t("已保存机器人配置"));
      setTimeout(() => setNotice(""), 2500);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleCreateBot = async () => {
    const cleanName = createName.trim();
    if (!cleanName) {
      setError(t("请填写机器人名称"));
      return;
    }
    setCreating(true);
    setError("");
    try {
      const initialConfig = createDefaultBotConfigV2(createAdapter);
      if (createAdapter === "qq_official" && createAppId.trim()) {
        initialConfig.connection.qqOfficial = {
          ...(initialConfig.connection.qqOfficial ?? { appId: "" }),
          appId: createAppId.trim(),
        };
      }
      const res = await Api.createBot({
        shopId,
        name: cleanName,
        adapter: createAdapter,
        config: initialConfig,
        ...(createAdapter === "qq_official" && createAppSecret.trim()
          ? { qqOfficialSecret: createAppSecret.trim() }
          : {}),
      });
      setBots((prev) => [...(prev ?? []), res.bot]);
      setSelectedBotId(res.bot.id);
      setActiveTab("setup");
      setCreateOpen(false);
      setCreateName("");
      setCreateAppId("");
      setCreateAppSecret("");
      if (res.botToken) {
        setIssuedTokenBanner({ botName: res.bot.name, token: res.botToken });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
    }
  };

  const handleRotateToken = async () => {
    if (!activeBot || !canWrite) return;
    setRotatingToken(true);
    setError("");
    try {
      const res = await Api.updateBot(activeBot.id, { rotateToken: true });
      setBots((prev) => (prev ?? []).map((b) => (b.id === res.bot.id ? res.bot : b)));
      if (res.botToken) {
        setIssuedTokenBanner({ botName: res.bot.name, token: res.botToken });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRotatingToken(false);
    }
  };

  const handleSyncPanels = async () => {
    if (!activeBot || !canWrite) return;
    setSyncingPanels(true);
    setSyncResult("");
    setError("");
    try {
      const res = await Api.syncBotQqCommands(activeBot.id);
      setSyncResult(`${t("指令面板同步成功")}（${res.panels.length} ${t("项已更新")}）`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncingPanels(false);
    }
  };

  const handleTestQqConnection = async () => {
    if (!activeBot || !canWrite) return;
    setTestingQqConnection(true);
    setQqTestResult("");
    setError("");
    try {
      const res = await Api.testBotQqConnection(activeBot.id);
      setQqTestResult(`${t("连通性正常")}（AppID ${res.appId}，${res.latencyMs} ms）`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setTestingQqConnection(false);
    }
  };

  const handleDeleteBot = async () => {
    if (!activeBot || !canWrite) return;
    setError("");
    try {
      await Api.deleteBot(activeBot.id);
      const nextList = (bots ?? []).filter((b) => b.id !== activeBot.id);
      setBots(nextList);
      setSelectedBotId(nextList[0]?.id ?? "");
      setNotice(t("已删除机器人"));
      setTimeout(() => setNotice(""), 2500);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleExport = async () => {
    if (!activeBot) return;
    setError("");
    try {
      const data = await Api.exportBot(activeBot.id, false);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `prism-bot-${activeBot.name.replace(/[^\w\u4e00-\u9fa5-]+/g, "_")}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleImportFile = async (file: File | null) => {
    if (!file || !activeBot || !canWrite) return;
    setError("");
    try {
      const text = await file.text();
      const res = await Api.importBot(activeBot.id, text);
      setBots((prev) => (prev ?? []).map((b) => (b.id === res.bot.id ? res.bot : b)));
      hydratedBotIdRef.current = res.bot.id;
      hydrateDraftFromBot(res.bot);
      void loadChatsForBot(res.bot.id);
      const warningText = res.warnings.length
        ? `（${res.warnings.map((w) => w.message).join("；")}）`
        : "";
      setNotice(
        `${t("导入成功")}：${res.summary.profiles} ${t("个播报方案")} · ${res.summary.aliases} ${t("条指令别名")}${warningText}`,
      );
      setTimeout(() => setNotice(""), 5000);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (bots === null) {
    return <State error={error} />;
  }

  const chatCount = new Set([...chats.map((c) => c.channel), ...Object.keys(configDraft.access.chats)]).size;
  const profileCount = configDraft.broadcasts.profiles.length;
  const customCmdCount =
    Object.keys(configDraft.commands.aliases ?? {}).length +
    Object.keys(configDraft.commands.defaultTemplates).length;

  const studioTabs: ReadonlyArray<{
    id: StudioTab;
    label: string;
    icon: typeof MessageSquare;
    badge?: number;
  }> = [
    { id: "access", label: "群聊与权限", icon: MessageSquare, ...(chatCount ? { badge: chatCount } : {}) },
    { id: "broadcasts", label: "播报方案", icon: Bell, ...(profileCount ? { badge: profileCount } : {}) },
    { id: "commands", label: "指令与回复", icon: Terminal, ...(customCmdCount ? { badge: customCmdCount } : {}) },
    { id: "setup", label: "连接与基础", icon: Plug },
  ];

  return (
    <div className="mx-auto grid w-full max-w-6xl gap-5" data-tour="bots-page">
      {/* One-time Koishi Token Banner */}
      {issuedTokenBanner && (
        <div className="admin-card flex flex-wrap items-center justify-between gap-3 border-emerald-500/35 bg-emerald-500/[0.06] px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold text-emerald-800 dark:text-emerald-200">
              {t("已签发 Koishi 接入密钥")} · {issuedTokenBanner.botName}（{t("仅显示这一次，请立即复制保存")}）
            </div>
            <code className="mt-1 block truncate font-mono text-xs text-ink">
              {issuedTokenBanner.token}
            </code>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={`${primary} !min-h-8 !text-xs`}
              onClick={async () => {
                await navigator.clipboard.writeText(issuedTokenBanner.token).catch(() => {});
                setCopiedToken(true);
                setTimeout(() => setCopiedToken(false), 1800);
              }}
            >
              {copiedToken ? <Check size={13} /> : <Copy size={13} />}
              {copiedToken ? t("已复制") : t("复制密钥")}
            </button>
            <button
              type="button"
              className="rounded-full p-1 text-ink/50 hover:bg-ink/8"
              onClick={() => setIssuedTokenBanner(null)}
            >
              <X size={15} />
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-2xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-700 dark:text-emerald-200">
          {notice}
        </div>
      )}

      {/* Top Bot Switcher & Actions Bar */}
      <header className="admin-card flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-2">
          {bots.map((b) => {
            const active = b.id === activeBot?.id;
            const status = botStatusMeta(b);
            return (
              <button
                key={b.id}
                type="button"
                onClick={() => {
                  if (b.id === activeBot?.id) return;
                  if (
                    isDirty &&
                    !window.confirm(t("当前机器人有未保存的修改，切换将放弃这些修改，是否继续？"))
                  ) {
                    return;
                  }
                  setSelectedBotId(b.id);
                }}
                className={`focus-ring inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-[13px] font-medium transition-all ${
                  active
                    ? "border-ink bg-ink text-white shadow-sm"
                    : "border-ink/12 bg-panel text-ink/75 hover:border-ink/30 hover:text-ink"
                }`}
              >
                <span className={`size-2 rounded-full ${status.dot}`} />
                <span>{b.name}</span>
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[10.5px] ${
                    active ? "bg-white/15 text-white/90" : "bg-ink/[0.06] text-ink/55"
                  }`}
                >
                  {b.adapter === "qq_official" ? "QQ 官方" : "Koishi"}
                </span>
              </button>
            );
          })}

          {canWrite && (
            <button
              type="button"
              data-tour="bots-create-btn"
              onClick={() => {
                setError("");
                setCreateOpen(true);
              }}
              className={`${button} !min-h-8 !px-3 !text-xs`}
            >
              <Plus size={14} />
              {t("新建机器人")}
            </button>
          )}
        </div>

        {activeBot && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={`${buttonQuiet} !min-h-8 !text-xs`}
              onClick={handleExport}
            >
              <Download size={13} />
              {t("导出")}
            </button>
            {canWrite && (
              <>
                <input
                  ref={importInputRef}
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0] ?? null;
                    e.target.value = "";
                    void handleImportFile(f);
                  }}
                />
                <button
                  type="button"
                  className={`${buttonQuiet} !min-h-8 !text-xs`}
                  onClick={() => {
                    if (
                      isDirty &&
                      !window.confirm(t("导入将覆盖当前机器人配置并放弃未保存的修改，是否继续？"))
                    ) {
                      return;
                    }
                    importInputRef.current?.click();
                  }}
                >
                  <Upload size={13} />
                  {t("导入")}
                </button>
              </>
            )}

            {canWrite && (
              <>
                {isDirty && (
                  <button
                    type="button"
                    className={`${buttonQuiet} !min-h-8 !text-xs`}
                    onClick={() => {
                      hydrateDraftFromBot(activeBot);
                      setRemarksDraft(baseRemarks);
                    }}
                  >
                    <RotateCcw size={13} />
                    {t("放弃修改")}
                  </button>
                )}
                <button
                  type="button"
                  disabled={!isDirty || saving}
                  onClick={handleSave}
                  className={`${primary} !min-h-9`}
                >
                  <Save size={14} />
                  {saving ? t("保存中…") : isDirty ? t("保存更改") : t("已保存")}
                </button>
              </>
            )}
          </div>
        )}
      </header>

      {!activeBot ? (
        <section className="admin-card px-6 py-16 text-center">
          <Bot size={36} className="mx-auto text-ink/30" />
          <h2 className="mt-3 text-base font-semibold text-ink">{t("还没有配置店铺机器人")}</h2>
          <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-ink/55">
            {t("机器人用于连接 QQ 官方机器人或 Koishi / OneBot 群聊，支持玩家自助查询、入场、机台控制与实时事件播报。")}
          </p>
          {canWrite && (
            <button
              type="button"
              data-tour="bots-create-btn"
              onClick={() => {
                setError("");
                setCreateOpen(true);
              }}
              className={`${primary} mt-5`}
            >
              <Plus size={15} />
              {t("新建第一个机器人")}
            </button>
          )}
        </section>
      ) : (
        <>
          {/* 4 Orthogonal Pillar Tabs */}
          <nav
            aria-label={t("机器人配置分区")}
            className="flex flex-wrap items-center justify-between gap-3 border-b border-ink/10 pb-2"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              {studioTabs.map(({ id, label, icon: Icon, badge }) => {
                const active = activeTab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setActiveTab(id)}
                    className={`focus-ring inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-medium transition-colors ${
                      active
                        ? "bg-ink text-white"
                        : "text-ink/65 hover:bg-ink/[0.05] hover:text-ink"
                    }`}
                  >
                    <Icon size={15} />
                    <span>{t(label)}</span>
                    {badge !== undefined && (
                      <span
                        className={`rounded-full px-1.5 py-0.2 text-[11px] ${
                          active ? "bg-white/20 text-white" : "bg-ink/[0.08] text-ink/65"
                        }`}
                      >
                        {badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-2 text-xs text-ink/50">
              <span className={`size-2 rounded-full ${botStatusMeta(activeBot).dot}`} />
              <span>{t(botStatusMeta(activeBot).label)}</span>
              {isDirty && (
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  {t("有未保存修改")}
                </span>
              )}
            </div>
          </nav>

          {/* Active Pillar Content */}
          <div>
            {activeTab === "access" && (
              <BotAccessTab
                key={activeBot.id}
                config={configDraft}
                chats={chats}
                privateCandidates={privateCandidates}
                remarks={remarksDraft}
                resourceGroups={resourceGroups}
                pricingPlans={pricingPlans}
                canWrite={canWrite}
                onChangeConfig={setConfigDraft}
                onChangeRemark={(channel, remark) =>
                  setRemarksDraft((prev) => ({ ...prev, [channel]: remark }))
                }
              />
            )}
            {activeTab === "broadcasts" && (
              <BotBroadcastsTab
                key={activeBot.id}
                config={configDraft}
                chats={chats}
                remarks={remarksDraft}
                canWrite={canWrite}
                onChangeConfig={setConfigDraft}
              />
            )}
            {activeTab === "commands" && (
              <BotCommandsTab
                key={activeBot.id}
                config={configDraft}
                chats={chats}
                remarks={remarksDraft}
                canWrite={canWrite}
                onChangeConfig={setConfigDraft}
              />
            )}
            {activeTab === "setup" && (
              <BotSetupTab
                key={activeBot.id}
                bot={activeBot}
                isDirty={isDirty}
                name={nameDraft}
                enabled={enabledDraft}
                config={configDraft}
                qqSecretDraft={qqSecretDraft}
                clearQqSecret={clearQqSecret}
                doors={doors}
                resourceGroups={resourceGroups}
                pricingPlans={pricingPlans}
                canWrite={canWrite}
                syncingPanels={syncingPanels}
                testingQqConnection={testingQqConnection}
                rotatingToken={rotatingToken}
                syncResult={syncResult}
                qqTestResult={qqTestResult}
                onChangeName={setNameDraft}
                onChangeEnabled={setEnabledDraft}
                onChangeConfig={setConfigDraft}
                onChangeQqSecret={setQqSecretDraft}
                onToggleClearQqSecret={setClearQqSecret}
                onRotateToken={handleRotateToken}
                onTestQqConnection={handleTestQqConnection}
                onSyncPanels={handleSyncPanels}
                onDeleteBot={handleDeleteBot}
              />
            )}
          </div>
        </>
      )}

      {/* Create Bot Modal */}
      {createOpen && (
        <Modal title={t("新建机器人")} close={() => setCreateOpen(false)}>
          <div className="grid gap-4">
            <Field label={t("机器人名称")}>
              <input
                type="text"
                autoFocus
                value={createName}
                onChange={(e) => setCreateName(e.target.value)}
                placeholder={t("例如：店内官方机器人")}
                className={input}
              />
            </Field>
            <Field label={t("接入方式")}>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { id: "qq_official", label: "QQ 官方机器人", desc: "Webhook 直连 + 富文本按钮" },
                    { id: "koishi", label: "Koishi / OneBot", desc: "长连接 + 多平台 + 定时播报" },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setCreateAdapter(item.id)}
                    className={`rounded-xl border p-3 text-left ${
                      createAdapter === item.id
                        ? "border-ink bg-ink/[0.04]"
                        : "border-ink/12 bg-panel"
                    }`}
                  >
                    <div className="text-[13px] font-semibold text-ink">{t(item.label)}</div>
                    <div className="mt-0.5 text-[11px] text-ink/55">{t(item.desc)}</div>
                  </button>
                ))}
              </div>
            </Field>
            {createAdapter === "qq_official" && (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="AppID">
                  <input
                    type="text"
                    value={createAppId}
                    onChange={(e) => setCreateAppId(e.target.value)}
                    placeholder={t("可创建后再填写")}
                    className={`${input} !font-mono !text-xs`}
                  />
                </Field>
                <Field label="AppSecret">
                  <input
                    type="password"
                    value={createAppSecret}
                    onChange={(e) => setCreateAppSecret(e.target.value)}
                    placeholder={t("可创建后再填写")}
                    className={`${input} !font-mono !text-xs`}
                  />
                </Field>
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className={button} onClick={() => setCreateOpen(false)}>
                {t("取消")}
              </button>
              <button
                type="button"
                disabled={creating || !createName.trim()}
                className={primary}
                onClick={handleCreateBot}
              >
                {creating ? t("创建中…") : t("创建机器人")}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
