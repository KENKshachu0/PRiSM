import { Plus, Trash2 } from "lucide-react";
import {
  BOT_QUICK_ACTION_CATALOG,
  botCommandDisplayLabel,
  botSceneButtonConfigError,
  type BotAdapterCapabilities,
  type BotButtonActionType,
  type BotButtonPermission,
  type BotButtonStyle,
  type BotCommandAliasMap,
  type BotCustomButton,
  type BotSceneButtonConfig,
  type BotSceneButtonMode,
} from "@prism/core";
import { useI18n } from "../../../i18n";
import { Field, button, input } from "../shared";

const ACTION_TYPE_LABELS: Record<BotButtonActionType, string> = {
  callback: "交互回调指令",
  command: "直接发送指令",
  input: "预填输入框",
  link: "打开 HTTPS 链接",
};

const STYLE_LABELS: Record<BotButtonStyle, string> = {
  gray: "灰线边框",
  blue: "蓝线边框",
  danger: "白底红字（警示）",
  primary_solid: "蓝底白字（强调）",
};

const PERMISSION_LABELS: Record<BotButtonPermission, string> = {
  everyone: "所有人可点",
  admin_only: "仅管理员可点",
};

const MODE_OPTIONS: ReadonlyArray<readonly [BotSceneButtonMode, string]> = [
  ["default", "使用默认按钮"],
  ["append", "在默认后追加"],
  ["replace", "替换为自定义"],
  ["none", "隐藏全部按钮"],
];

const compactBtn = `${button} !min-h-8 !rounded-xl !px-2.5 !py-1 !text-xs`;

/**
 * Adapter-driven per-scene / per-event interactive button editor.
 * Dynamically renders only the button features declared supported by `adapterCaps.buttons`.
 */
export function BotButtonEditor({
  adapterCaps,
  value,
  onChange,
  contextVars = [],
  commandAliases = {},
  inheritedFromBot = false,
  disabled = false,
}: {
  adapterCaps: BotAdapterCapabilities;
  value?: BotSceneButtonConfig;
  onChange: (next: BotSceneButtonConfig | undefined) => void;
  contextVars?: ReadonlyArray<{ key: string; label?: string }>;
  commandAliases?: BotCommandAliasMap;
  inheritedFromBot?: boolean;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const caps = adapterCaps.buttons;
  const mode: BotSceneButtonMode = value?.mode ?? "default";
  const buttons = value?.buttons ?? [];
  const error = value ? botSceneButtonConfigError(value, caps) : null;

  if (!caps.supported) {
    return (
      <div className="bill-entry !mb-0 grid gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium">{t("快捷操作按钮")}</span>
          <span className="rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink/60">
            {t(adapterCaps.label)}
          </span>
        </div>
        <p className="text-xs text-ink/55">
          {t(
            adapterCaps.id === "qq_official"
              ? "当前未启用富文本消息，交互按钮不会发送；开启 QQ 官方机器人的富文本消息后可在此自定义。"
              : "当前适配器暂不支持交互按钮；切换到支持按钮的适配器（如 QQ 官方机器人）后可在此自定义。",
          )}
        </p>
      </div>
    );
  }

  const update = (next: BotSceneButtonConfig) => {
    if (disabled) return;
    if (next.mode === "default" && (!next.buttons || next.buttons.length === 0)) {
      onChange(undefined);
    } else {
      onChange(next);
    }
  };

  const setMode = (nextMode: BotSceneButtonMode) => {
    if (disabled) return;
    if (nextMode === "default") {
      onChange(undefined);
      return;
    }
    update({
      mode: nextMode,
      ...(nextMode === "append" || nextMode === "replace" ? { buttons } : {}),
    });
  };

  const setButtons = (nextButtons: BotCustomButton[]) => {
    update({ mode: mode === "default" || mode === "none" ? "append" : mode, buttons: nextButtons });
  };

  const addBlankButton = () => {
    if (disabled || buttons.length >= caps.maxButtonsTotal) return;
    const defaultActionType = caps.actionTypes[0] ?? "callback";
    setButtons([
      ...buttons,
      {
        id: `btn_${Date.now().toString(36)}_${buttons.length + 1}`,
        label: "快捷操作",
        actionType: defaultActionType,
        data: "/list",
        style: caps.styles[0] ?? "gray",
        permission: caps.permissions[0] ?? "everyone",
      },
    ]);
  };

  const addPresetButton = (presetId: (typeof BOT_QUICK_ACTION_CATALOG)[number]["id"]) => {
    if (disabled || buttons.length >= caps.maxButtonsTotal) return;
    const preset = BOT_QUICK_ACTION_CATALOG.find((item) => item.id === presetId);
    if (!preset) return;
    const cmdText = `/${botCommandDisplayLabel(preset.commandId, commandAliases)}`;
    setButtons([
      ...buttons,
      {
        id: `pre_${preset.id}_${Date.now().toString(36).slice(-4)}`,
        label: preset.label,
        actionType: "callback",
        data: cmdText,
        style: preset.style === "primary" ? "blue" : preset.style === "danger" ? "danger" : "gray",
        permission: preset.staffOnly ? "admin_only" : "everyone",
        ...(preset.confirm ? { confirm: { ...preset.confirm } } : {}),
      },
    ]);
  };

  const updateButton = (index: number, patch: Partial<BotCustomButton>) => {
    setButtons(buttons.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  };

  const removeButton = (index: number) => {
    setButtons(buttons.filter((_, i) => i !== index));
  };

  const showCustomList = mode === "append" || mode === "replace";

  return (
    <div className="bill-entry !mb-0 grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">{t("快捷操作按钮")}</span>
        <div role="tablist" aria-label={t("按钮模式")} className="admin-segmented inline-flex flex-wrap items-center">
          {MODE_OPTIONS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              disabled={disabled}
              aria-selected={mode === id}
              onClick={() => setMode(id)}
              className="focus-ring admin-seg-btn !px-2.5 !py-1 !text-xs"
            >
              {t(label)}
            </button>
          ))}
        </div>
      </div>

      {mode === "default" && (
        <p className="text-xs text-ink/55">
          {t(
            inheritedFromBot
              ? "当前未单独覆盖，正在继承 Bot 默认按钮配置。选择其他模式可独立设置。"
              : "默认跟随系统内置的上下文按钮与当前 Bot 默认快捷操作栏。选择「追加」或「替换」可针对当前场景自由配置按钮。",
          )}
        </p>
      )}
      {mode === "none" && (
        <p className="text-xs text-ink/55">
          {t("发送该场景消息时不附带任何交互按钮。")}
        </p>
      )}

      {showCustomList && (
        <div className="grid gap-3">
          {!disabled && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className={compactBtn}
                disabled={disabled || buttons.length >= caps.maxButtonsTotal}
                onClick={addBlankButton}
              >
                <Plus size={13} aria-hidden="true" />
                {t("新增按钮")}
              </button>
              <span className="text-xs text-ink/50">{t("快捷预设：")}</span>
              {BOT_QUICK_ACTION_CATALOG.slice(0, 6).map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="focus-ring rounded-lg border border-ink/15 bg-panel px-2 py-1 text-xs text-ink/75 transition-colors hover:border-mint/50 hover:bg-mint/10"
                  disabled={disabled || buttons.length >= caps.maxButtonsTotal}
                  onClick={() => addPresetButton(preset.id)}
                >
                  + {t(preset.label)}
                </button>
              ))}
            </div>
          )}

          {buttons.length === 0 ? (
            <p className="rounded-xl border border-dashed border-ink/15 px-3 py-2.5 text-xs text-ink/55">
              {t("还没有自定义按钮，点击「新增按钮」或上方预设添加。")}
            </p>
          ) : (
            <div className="grid gap-2.5">
              {buttons.map((btn, idx) => (
                <div key={btn.id} className="grid gap-2.5 rounded-xl border border-ink/10 bg-panel p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-ink/75">
                      {t("按钮 #{index}", { index: idx + 1 })}
                    </span>
                    {!disabled && (
                      <button
                        type="button"
                        className="focus-ring inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-coral hover:bg-coral/10"
                        onClick={() => removeButton(idx)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        {t("删除")}
                      </button>
                    )}
                  </div>

                  <div className="grid gap-2 sm:grid-cols-3">
                    <Field label="按钮文案">
                      <input
                        className={input}
                        disabled={disabled}
                        maxLength={20}
                        value={btn.label}
                        placeholder={t("最多 10 字（支持变量）")}
                        onChange={(e) => updateButton(idx, { label: e.target.value })}
                      />
                    </Field>
                    <Field label="动作类型">
                      <select
                        className={input}
                        disabled={disabled}
                        value={btn.actionType}
                        onChange={(e) => {
                          const nextType = e.target.value as BotButtonActionType;
                          updateButton(idx, {
                            actionType: nextType,
                            ...(nextType !== "callback" ? { confirm: undefined } : {}),
                          });
                        }}
                      >
                        {caps.actionTypes.map((type) => (
                          <option key={type} value={type}>{t(ACTION_TYPE_LABELS[type])}</option>
                        ))}
                      </select>
                    </Field>
                    <Field label="按钮样式">
                      <select
                        className={input}
                        disabled={disabled}
                        value={btn.style ?? "gray"}
                        onChange={(e) => updateButton(idx, { style: e.target.value as BotButtonStyle })}
                      >
                        {caps.styles.map((style) => (
                          <option key={style} value={style}>{t(STYLE_LABELS[style])}</option>
                        ))}
                      </select>
                    </Field>
                  </div>

                  <Field label={btn.actionType === "link" ? "跳转链接（HTTPS）" : "触发指令或输入内容"}>
                    <input
                      className={`${input} font-mono`}
                      disabled={disabled}
                      maxLength={200}
                      value={btn.data}
                      placeholder={btn.actionType === "link" ? "https://..." : "/billing {playerId}"}
                      onChange={(e) => updateButton(idx, { data: e.target.value })}
                    />
                  </Field>

                  {!disabled && caps.supportsContextVariables && contextVars.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-[11px] text-ink/50">{t("插入上下文变量到指令：")}</span>
                      {contextVars.map((v) => (
                        <button
                          key={v.key}
                          type="button"
                          className="focus-ring rounded border border-ink/15 bg-ink/[0.02] px-1.5 py-0.5 font-mono text-[11px] hover:border-mint/50 hover:bg-mint/10"
                          title={v.label ? t(v.label) : undefined}
                          onClick={() => updateButton(idx, { data: `${btn.data}{${v.key}}` })}
                        >
                          {`{${v.key}}`}
                        </button>
                      ))}
                    </div>
                  )}

                  <details className="border-t border-ink/[0.06] pt-2 text-xs">
                    <summary className="cursor-pointer font-medium text-ink/65">
                      {t(
                        btn.visitedLabel || btn.permission === "admin_only" || btn.row !== undefined || btn.confirm
                          ? "高级选项（已配置）"
                          : "高级选项（可选）",
                      )}
                    </summary>
                    <div className="mt-2 grid gap-2.5">
                      <div className="grid gap-2 sm:grid-cols-3">
                        {caps.supportsVisitedLabel && (
                          <Field label="点击后文案（可选）">
                            <input
                              className={input}
                              disabled={disabled}
                              maxLength={20}
                              value={btn.visitedLabel ?? ""}
                              placeholder={t("留空同按钮文案")}
                              onChange={(e) => updateButton(idx, { visitedLabel: e.target.value || undefined })}
                            />
                          </Field>
                        )}
                        <Field label="点击权限">
                          <select
                            className={input}
                            disabled={disabled}
                            value={btn.permission ?? "everyone"}
                            onChange={(e) => updateButton(idx, { permission: e.target.value as BotButtonPermission })}
                          >
                            {caps.permissions.map((perm) => (
                              <option key={perm} value={perm}>{t(PERMISSION_LABELS[perm])}</option>
                            ))}
                          </select>
                        </Field>
                        <Field label="所在行">
                          <select
                            className={input}
                            disabled={disabled}
                            value={btn.row === undefined ? "" : String(btn.row)}
                            onChange={(e) =>
                              updateButton(idx, { row: e.target.value === "" ? undefined : Number(e.target.value) })
                            }
                          >
                            <option value="">{t("自动")}</option>
                            {Array.from({ length: caps.maxRows }, (_, r) => (
                              <option key={r} value={String(r)}>{t("第 {row} 行", { row: r + 1 })}</option>
                            ))}
                          </select>
                        </Field>
                      </div>
                      {caps.supportsConfirmModal && btn.actionType === "callback" && (
                        <div className="grid gap-2 sm:grid-cols-3">
                          <Field label="弹窗提示语">
                            <input
                              className={input}
                              disabled={disabled}
                              maxLength={60}
                              value={btn.confirm?.content ?? ""}
                              placeholder={t("留空不弹窗")}
                              onChange={(e) => {
                                const content = e.target.value;
                                updateButton(idx, {
                                  confirm: content.trim()
                                    ? { ...(btn.confirm ?? { content }), content }
                                    : undefined,
                                });
                              }}
                            />
                          </Field>
                          <Field label="确认按钮">
                            <input
                              className={input}
                              maxLength={4}
                              value={btn.confirm?.confirmText ?? ""}
                              placeholder={t("确认")}
                              disabled={disabled || !btn.confirm}
                              onChange={(e) =>
                                btn.confirm && updateButton(idx, { confirm: { ...btn.confirm, confirmText: e.target.value || undefined } })
                              }
                            />
                          </Field>
                          <Field label="取消按钮">
                            <input
                              className={input}
                              maxLength={4}
                              value={btn.confirm?.cancelText ?? ""}
                              placeholder={t("取消")}
                              disabled={disabled || !btn.confirm}
                              onChange={(e) =>
                                btn.confirm && updateButton(idx, { confirm: { ...btn.confirm, cancelText: e.target.value || undefined } })
                              }
                            />
                          </Field>
                        </div>
                      )}
                    </div>
                  </details>
                </div>
              ))}
            </div>
          )}
          {error && <p role="alert" className="text-xs text-coral">{error}</p>}
        </div>
      )}
    </div>
  );
}
