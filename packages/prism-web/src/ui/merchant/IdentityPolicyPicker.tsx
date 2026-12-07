import { useState, type ReactNode } from "react";
import {
  formatPlatformProviderLabel,
  isValidPlatformBindingProvider,
  type PlatformBindingMode,
} from "@prism/core";
import { useI18n } from "../../i18n";
import type { IdentityPolicy } from "./setup-guide";

const DEFAULT_PROVIDER_SUGGESTIONS = ["qqbot", "onebot"] as const;

/**
 * Binding first, because it is what makes a player traceable and lets a shop
 * admit only its group's members. "Existing profiles only" is a migration
 * setting, so it sits under binding instead of beside it.
 */
export function IdentityPolicyPicker({
  value,
  change,
  name = "identity-policy",
  requiredProviders,
  requiredMode = "any",
  availableProviders,
  onRequiredChange,
}: {
  value: IdentityPolicy;
  change: (value: IdentityPolicy) => void;
  name?: string;
  requiredProviders?: string[];
  requiredMode?: PlatformBindingMode;
  availableProviders?: string[];
  onRequiredChange?: (next: {
    requiredBindingProviders: string[];
    requiredBindingMode: PlatformBindingMode;
  }) => void;
}) {
  const { t, locale } = useI18n();
  const [customInput, setCustomInput] = useState("");
  const [customError, setCustomError] = useState("");
  const binding = value !== "web";
  const selected = requiredProviders ?? [];
  const providerOptions = Array.from(
    new Set([
      ...(availableProviders ?? []),
      ...DEFAULT_PROVIDER_SUGGESTIONS,
      ...selected,
    ]),
  );

  const toggleProvider = (provider: string) => {
    if (!onRequiredChange) return;
    const exists = selected.includes(provider);
    const next = exists
      ? selected.filter((item) => item !== provider)
      : [...selected, provider];
    onRequiredChange({
      requiredBindingProviders: next,
      requiredBindingMode: next.length >= 2 ? requiredMode : "any",
    });
  };

  const addCustomProvider = () => {
    if (!onRequiredChange) return;
    const clean = customInput.trim().toLowerCase();
    if (!clean) return;
    if (!isValidPlatformBindingProvider(clean)) {
      setCustomError(t("请输入有效的平台标识（小写字母开头，不能是系统内置身份）"));
      return;
    }
    setCustomError("");
    if (!selected.includes(clean)) {
      const next = [...selected, clean];
      onRequiredChange({
        requiredBindingProviders: next,
        requiredBindingMode: next.length >= 2 ? requiredMode : "any",
      });
    }
    setCustomInput("");
  };

  const option = (
    checked: boolean,
    select: () => void,
    title: string,
    description: string,
    extra?: ReactNode,
  ) => (
    <div
      className={`rounded-2xl p-3.5 text-sm transition-colors ${
        checked
          ? "bg-[var(--admin-nav-on)]"
          : "bg-[var(--admin-surface-hi)] hover:bg-[var(--admin-surface-press)]"
      }`}
    >
      <label className="flex cursor-pointer gap-3">
        <input className="mt-1" type="radio" name={name} checked={checked} onChange={select} />
        <span>
          <strong className="block">{t(title)}</strong>
          <span className="mt-1 block leading-relaxed text-ink/60">{t(description)}</span>
        </span>
      </label>
      {extra}
    </div>
  );
  return (
    <div className="grid gap-2">
      {option(
        binding,
        () => change(value === "existing" ? "existing" : "bot"),
        "要求绑定平台身份（推荐）",
        "玩家第一次进店前，把网页上的绑定码发给店铺 Bot。店家因此知道每位玩家的 QQ 号等身份；Bot 只在店铺群里响应时，只有群成员能进店。需要接入 Bot。",
        binding && (
          <div className="ml-7 mt-3 grid gap-3 border-t border-[var(--admin-outline-soft)] pt-3">
            <label className="flex cursor-pointer items-start gap-2.5">
              <input
                className="admin-switch mt-0.5"
                type="checkbox"
                role="switch"
                checked={value === "existing"}
                onChange={(event) => change(event.target.checked ? "existing" : "bot")}
              />
              <span>
                <span className="block">{t("只允许已有档案的玩家绑定")}</span>
                <span className="mt-0.5 block text-xs leading-relaxed text-ink/55">
                  {t("用于从旧系统迁移、玩家档案已导入的店。勾选后，没有档案的新玩家无法通过 Bot 绑定，需要店员确认绑定码。")}
                </span>
              </span>
            </label>

            {onRequiredChange && (
              <div className="grid gap-2.5 border-t border-[var(--admin-outline-soft)] pt-3">
                <div className="grid gap-1">
                  <span className="font-medium">{t("必绑平台身份")}</span>
                  <span className="text-xs leading-relaxed text-ink/55">
                    {t("指定玩家必须绑定的聊天平台；不选则只要绑定过任意平台身份即可游玩。")}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    aria-pressed={selected.length === 0}
                    onClick={() =>
                      onRequiredChange({
                        requiredBindingProviders: [],
                        requiredBindingMode: "any",
                      })
                    }
                    className={`rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors ${
                      selected.length === 0
                        ? "border-ink bg-ink text-panel"
                        : "border-ink/15 bg-panel text-ink/75 hover:border-ink/30 hover:text-ink"
                    }`}
                  >
                    {t("不限平台（任意已绑定身份即可）")}
                  </button>
                  {providerOptions.map((provider) => {
                    const active = selected.includes(provider);
                    const label = formatPlatformProviderLabel(provider, locale);
                    return (
                      <button
                        key={provider}
                        type="button"
                        aria-pressed={active}
                        onClick={() => toggleProvider(provider)}
                        className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors ${
                          active
                            ? "border-ink bg-ink text-panel"
                            : "border-ink/15 bg-panel text-ink/75 hover:border-ink/30 hover:text-ink"
                        }`}
                      >
                        <span>{label}</span>
                        {label !== provider && (
                          <span className={active ? "font-mono text-[11px] opacity-75" : "font-mono text-[11px] text-ink/45"}>
                            {provider}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    className="focus-ring min-h-9 w-52 rounded-lg border border-ink/15 bg-panel px-2.5 py-1.5 font-mono text-xs"
                    placeholder="discord / telegram / ..."
                    value={customInput}
                    onChange={(event) => {
                      setCustomInput(event.target.value);
                      if (customError) setCustomError("");
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        addCustomProvider();
                      }
                    }}
                  />
                  <button
                    type="button"
                    onClick={addCustomProvider}
                    disabled={!customInput.trim()}
                    className="rounded-lg border border-ink/15 bg-panel px-3 py-1.5 text-xs font-medium text-ink hover:border-ink/30 disabled:opacity-45"
                  >
                    {t("添加")}
                  </button>
                </div>
                {customError && <p className="text-xs text-coral">{customError}</p>}

                {selected.length >= 2 && (
                  <div className="grid gap-1.5 rounded-xl bg-panel/70 p-2.5">
                    <span className="text-xs font-medium text-ink/75">{t("满足方式")}</span>
                    <div className="grid gap-1.5 sm:grid-cols-2">
                      <label className="flex cursor-pointer items-start gap-2 rounded-lg p-1.5 hover:bg-ink/[0.03]">
                        <input
                          type="radio"
                          className="mt-0.5"
                          name={`${name}-required-mode`}
                          checked={requiredMode !== "all"}
                          onChange={() =>
                            onRequiredChange({
                              requiredBindingProviders: selected,
                              requiredBindingMode: "any",
                            })
                          }
                        />
                        <span className="grid gap-0.5">
                          <span className="text-xs font-medium">{t("满足其一（任选一个）")}</span>
                          <span className="text-[11px] leading-snug text-ink/55">
                            {t("玩家绑定所选平台中的任意一个即可游玩。")}
                          </span>
                        </span>
                      </label>
                      <label className="flex cursor-pointer items-start gap-2 rounded-lg p-1.5 hover:bg-ink/[0.03]">
                        <input
                          type="radio"
                          className="mt-0.5"
                          name={`${name}-required-mode`}
                          checked={requiredMode === "all"}
                          onChange={() =>
                            onRequiredChange({
                              requiredBindingProviders: selected,
                              requiredBindingMode: "all",
                            })
                          }
                        />
                        <span className="grid gap-0.5">
                          <span className="text-xs font-medium">{t("全部必绑（全部满足）")}</span>
                          <span className="text-[11px] leading-snug text-ink/55">
                            {t("玩家须完成所选全部平台的绑定后才能游玩。")}
                          </span>
                        </span>
                      </label>
                    </div>
                  </div>
                )}

                {selected.length > 0 && (
                  <p className="text-xs leading-relaxed text-ink/55">
                    {t("修改后，尚未绑定指定平台的已有玩家将在下次扫码或打开店铺主页时被引导补充绑定，历史已绑定身份会保留。若刚切换为其他机器人，请记得同步更新下方「绑定提示」。")}
                  </p>
                )}
              </div>
            )}
          </div>
        ),
      )}
      {option(
        !binding,
        () => change("web"),
        "登录网页账号即可",
        "玩家用 MuNET 或 Passkey 登录后直接进店，不需要 Bot。店家只知道玩家的 PRiSM 账号，不知道他在 QQ 等平台的身份。",
      )}
    </div>
  );
}
