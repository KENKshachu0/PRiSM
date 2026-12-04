import { useCallback, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { Api, api, type IdentityPricingRule, type ResourceGroup } from "../../api";
import { useI18n } from "../../i18n";
import { Field, buttonQuiet, input, primary, useMerchant, useResource } from "./shared";
import type { IdentityGroup } from "./IdentityGroups";
import { identityPricingDraft, moveIdentityPricingRule } from "./identity-pricing";

type BillablePlan = { id: string; name: string; kind: string; status: string; enabled: boolean };

/**
 * The shop's plans a group or a resource may bill: those a session can run, a
 * time plan or a fixed charge billed once per session.
 */
export function useBillablePlans(shopCode: string) {
  const [plans, setPlans] = useState<BillablePlan[]>([]);
  useEffect(() => {
    api<{ pricingConfigs: BillablePlan[] }>(`/api/v1/shops/${encodeURIComponent(shopCode)}/staff/pricing-configs`)
      .then((r) => setPlans(r.pricingConfigs.filter((plan) => (plan.kind === "time.priority" || plan.kind === "charge.fixed") && plan.status !== "archived")))
      .catch(() => setPlans([]));
  }, [shopCode]);
  return plans;
}

/**
 * The shop's resource groups. If they cannot be read, every resource is shown
 * in the default group, as it bills without other groups, and `error` says so.
 */
export function useResourceGroups(shopId: string) {
  const [groups, setGroups] = useState<ResourceGroup[] | null>(null);
  const [error, setError] = useState("");
  const reload = useCallback(
    () => Api.resourceGroups(shopId)
      .then((r) => { setGroups(r.resourceGroups); setError(""); })
      .catch((e: unknown) => {
        setGroups([{ id: "default", name: "默认资源组", enabled: true, isDefault: true, defaultPricingConfigId: null, resourceCount: 0 }]);
        setError(e instanceof Error ? e.message : "资源组读取失败");
      }),
    [shopId],
  );
  useEffect(() => { void reload(); }, [reload]);
  return { groups, error, reload };
}

/**
 * One resource group: its name, the plan its resources bill, and whether it
 * is in use. The default group is edited like any other; it only cannot be
 * deleted, because resources without a group of their own are in it.
 */
export function ResourceGroupEditor({ group, done }: { group?: ResourceGroup; done: () => void }) {
  const { t } = useI18n();
  const { shopId, shopCode } = useMerchant();
  const plans = useBillablePlans(shopCode);
  const [name, setName] = useState(group?.name ?? "");
  const [planId, setPlanId] = useState(group?.defaultPricingConfigId ?? "");
  const [enabled, setEnabled] = useState(group?.enabled ?? true);
  const identities = useResource<{ identityGroups: IdentityGroup[] }>("identity-groups");
  const [rules, setRules] = useState(() => identityPricingDraft(group?.identityPricingRules));
  const invalidRules = rules.some((rule) => rule.identityGroupIds.length === 0);
  const updateRule = (index: number, patch: Partial<IdentityPricingRule>) =>
    setRules((current) => current.map((rule, at) => at === index ? { ...rule, ...patch } : rule));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      done();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (invalidRules) { setError(t("每条计费规则请至少选择一个身份组")); return; }
        void run(() =>
          group
            ? Api.updateResourceGroup(group.id, {
                shopId,
                name: name.trim(),
                enabled,
                defaultPricingConfigId: planId || null,
                identityPricingRules: rules,
              })
            : Api.createResourceGroup({ shopId, name: name.trim(), defaultPricingConfigId: planId || null, identityPricingRules: rules }),
        );
      }}
    >
      <Field label="名称">
        <input
          className={input}
          maxLength={40}
          required
          placeholder={t("例如：休息区、桌游包间")}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <section className="grid gap-3" aria-label={t("身份组计费")}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium">{t("身份组计费")}</h3>
          <button type="button" className={buttonQuiet} disabled={busy || !identities.data}
            onClick={() => setRules((current) => [...current, { identityGroupIds: [], pricingConfigId: null }])}>
            <Plus size={15} aria-hidden="true" />{t("添加身份组计费")}
          </button>
        </div>
        <p className="text-sm leading-relaxed text-ink/60">{t("开始计费时从上到下匹配，属于任意一个所选身份组即可；只使用第一条匹配规则。未匹配时使用最后的「所有人」方案。")}</p>
        <p className="text-sm leading-relaxed text-ink/60">{t("资源单独指定的计费方案优先于资源组规则；身份变化不会自动切换进行中的计费会话。")}</p>
        {identities.error && <p role="alert" className="text-sm text-coral">{identities.error}</p>}
        {!identities.data && !identities.error && <p className="text-sm text-ink/60">{t("加载中...")}</p>}
        {identities.data && !identities.data.identityGroups.length && <p className="text-sm text-ink/60">{t("还没有身份组")}</p>}
        {rules.map((rule, index) => (
          <fieldset key={index} className="grid gap-3 rounded-xl border border-ink/15 p-3">
            <legend className="px-1 text-sm font-medium">{t("身份规则 {number}", { number: index + 1 })}</legend>
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-auto text-xs text-ink/60">{t("属于任意一个所选身份组（ANY）")}</span>
              <button type="button" className={buttonQuiet} disabled={busy || index === 0}
                aria-label={t("上移身份规则 {number}", { number: index + 1 })}
                onClick={() => setRules((current) => moveIdentityPricingRule(current, index, -1))}>
                <ArrowUp size={15} aria-hidden="true" />{t("上移")}
              </button>
              <button type="button" className={buttonQuiet} disabled={busy || index === rules.length - 1}
                aria-label={t("下移身份规则 {number}", { number: index + 1 })}
                onClick={() => setRules((current) => moveIdentityPricingRule(current, index, 1))}>
                <ArrowDown size={15} aria-hidden="true" />{t("下移")}
              </button>
              <button type="button" className={buttonQuiet} disabled={busy}
                aria-label={t("删除身份规则 {number}", { number: index + 1 })}
                onClick={() => setRules((current) => current.filter((_, at) => at !== index))}>
                <Trash2 size={15} aria-hidden="true" />{t("删除")}
              </button>
            </div>
            <div className="flex flex-wrap gap-3">
              {(identities.data?.identityGroups ?? []).map((identity) => (
                <label key={identity.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={rule.identityGroupIds.includes(identity.id)} disabled={busy}
                    onChange={(e) => updateRule(index, { identityGroupIds: e.target.checked
                      ? [...rule.identityGroupIds, identity.id]
                      : rule.identityGroupIds.filter((id) => id !== identity.id) })} />
                  {identity.name}
                </label>
              ))}
              {rule.identityGroupIds.filter((id) => identities.data && !identities.data.identityGroups.some((identity) => identity.id === id)).map((id) => (
                <label key={id} className="flex items-center gap-2 text-sm text-coral">
                  <input type="checkbox" checked disabled={busy}
                    onChange={() => updateRule(index, { identityGroupIds: rule.identityGroupIds.filter((one) => one !== id) })} />
                  {t("不可用的身份组：{id}", { id })}
                </label>
              ))}
            </div>
            {!rule.identityGroupIds.length && <p className="text-xs text-coral">{t("每条计费规则请至少选择一个身份组")}</p>}
            <Field label="计费方案">
              <select className={input} value={rule.pricingConfigId ?? ""} disabled={busy}
                onChange={(e) => updateRule(index, { pricingConfigId: e.target.value || null })}>
                <option value="">{t("不计费")}</option>
                {rule.pricingConfigId && !plans.some((plan) => plan.id === rule.pricingConfigId) && (
                  <option value={rule.pricingConfigId}>{t("当前方案：{id}", { id: rule.pricingConfigId })}</option>
                )}
                {plans.map((plan) => <option key={plan.id} value={plan.id}>{plan.name}{plan.enabled ? "" : ` (${t("已停用")})`}</option>)}
              </select>
            </Field>
          </fieldset>
        ))}
        <div className="grid gap-2 rounded-xl border border-ink/15 bg-ink/5 p-3">
          <h4 className="text-sm font-medium">{t("所有人（默认回退）")}</h4>
          <Field label="计费方案">
            <select className={input} value={planId} disabled={busy} onChange={(e) => setPlanId(e.target.value)}>
              <option value="">{t("不计费")}</option>
              {planId && !plans.some((plan) => plan.id === planId) && <option value={planId}>{t("当前方案：{id}", { id: planId })}</option>}
              {plans.map((plan) => (
                <option key={plan.id} value={plan.id}>
                  {plan.name}{plan.enabled ? "" : ` (${t("已停用")})`}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </section>
      {group && (
        <label className="flex cursor-pointer items-center justify-between gap-3 text-sm">
          <span>{t("启用")}</span>
          <input type="checkbox" role="switch" className="admin-switch" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        </label>
      )}
      {error && <p role="alert" className="text-sm text-coral">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={primary} disabled={busy || !name.trim() || invalidRules}>
          {t(group ? "保存" : "添加资源组")}
        </button>
        {group && !group.isDefault && (
          <button
            type="button"
            className={`${buttonQuiet} ml-auto`}
            disabled={busy || group.resourceCount > 0}
            title={group.resourceCount > 0 ? t("请先把组内资源移到其他资源组") : undefined}
            onClick={() => void run(() => Api.deleteResourceGroup(shopId, group.id))}
          >
            <Trash2 size={15} aria-hidden="true" />
            {t("删除资源组")}
          </button>
        )}
      </div>
    </form>
  );
}
