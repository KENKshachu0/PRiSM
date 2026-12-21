import { useI18n } from "../../i18n";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import {
  SHOP_PERMISSION_GROUPS,
  SHOP_PERMISSION_PRESETS,
  matchingShopPermissionPreset,
  normalizeShopPermissions,
  permissionsForPreset,
  resolveLocationTimeZone,
  toggleShopPermission,
  type ShopPermission,
  type ShopPermissionPresetId,
} from "@prism/core";
import { ChevronDown, ChevronUp, Plus, Save, ShieldCheck, Trash2 } from "lucide-react";
import { Api, api, type Shop, type ShopMember } from "../../api";
import { input, button, buttonQuiet, primary } from "./shared";
import { MapPicker } from "../MapPicker";
import { CoordinateInput } from "./CoordinateInput";
import { ShopHeroEditor } from "../ShopHeroEditor";

export function ShopForm({
  shop,
  onSaved,
  back,
  billingSetup,
  hideLocation = false,
}: {
  shop?: Shop | null;
  billingSetup?: Record<string, unknown>;
  onSaved: (shop: Shop, token?: string) => void | Promise<void>;
  /** Shown beside save when the form is the last step of a wizard. */
  back?: () => void;
  /** Hide map coordinates & geofence radius when edited inside the dedicated Location tab. */
  hideLocation?: boolean;
}) {
  const { t, errorText } = useI18n();
  const [name, setName] = useState(shop?.name ?? "");
  const [heroData, setHeroData] = useState<string | null | undefined>(
    undefined,
  );
  const [latitude, setLatitude] = useState<number | null>(
    shop?.latitude ?? null,
  );
  const [longitude, setLongitude] = useState<number | null>(
    shop?.longitude ?? null,
  );
  const timeZone = useMemo(() => {
    if (latitude === null || longitude === null) return null;
    try { return resolveLocationTimeZone(latitude, longitude); }
    catch { return null; }
  }, [latitude, longitude]);
  const [radiusMeters, setRadiusMeters] = useState(
    String(shop?.radiusMeters ?? shop?.radius_meters ?? 80),
  );
  const [heroBusy, setHeroBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (shop) {
      setName(shop.name);
      setHeroData(undefined);
      setLatitude(shop.latitude);
      setLongitude(shop.longitude);
      setRadiusMeters(String(shop.radiusMeters ?? shop.radius_meters ?? 80));
    }
  }, [shop]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (latitude === null || longitude === null || !timeZone) {
      setError("请在地图上选择或填写店铺位置");
      return;
    }
    const radius = Number(radiusMeters);
    if (!Number.isFinite(radius) || radius < 30 || radius > 1000) {
      setError("店铺定位范围必须在 30 到 1000 米之间");
      return;
    }
    if (heroBusy) {
      setError("请先完成封面裁剪");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (shop) {
        const result = await Api.updateShop(shop.id, {
          name,
          ...(heroData !== undefined ? { heroData } : {}),
          ...(!hideLocation ? { latitude, longitude, radiusMeters: radius } : {}),
        });
        window.dispatchEvent(new Event("prism-shop-settings"));
        await onSaved(result.shop);
      } else {
        const result = await api<{ shop: Shop; botToken: string | null }>(
          "/api/v1/merchant/shops",
          {
            method: "POST",
            body: JSON.stringify({
              billingSetup,
              name,
              ...(heroData !== undefined ? { heroData } : {}),
              latitude,
              longitude,
              radiusMeters: radius,
            }),
          },
        );
        setName("");
        setHeroData(null);
        setLatitude(null);
        setLongitude(null);
        setRadiusMeters("80");
        await onSaved(result.shop, result.botToken ?? undefined);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存店铺失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit}>
      {error && (
        <p role="alert" className="mb-4 rounded border border-coral/30 bg-coral/10 px-3 py-2 text-sm text-coral">
          {errorText(error)}
        </p>
      )}
      <div className="grid gap-4">
        <label className="grid gap-1.5 text-sm font-medium">
          {t("店铺名称")}
          <input
            className={input}
            placeholder={t("万达广场机厅")}
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
          />
        </label>

        <ShopHeroEditor
          key={shop?.id ?? "new"}
          value={heroData === undefined ? (shop?.heroUrl ?? null) : heroData}
          onChange={setHeroData}
          onBusy={setHeroBusy}
        />

        {hideLocation ? (
          <p className="text-xs leading-relaxed text-ink/55">
            {t("店铺地理坐标与围栏范围请在")}{" "}
            <Link className="underline" to="?group=location">{t("位置校验")}</Link>{" "}
            {t("中调整。")}
          </p>
        ) : (
          <>
        <div>
          <span className="mb-1.5 block text-sm font-medium">
            {t("店铺位置")}
          </span>
          <MapPicker
            latitude={latitude}
            longitude={longitude}
            onChange={(lat, lng) => {
              setLatitude(lat);
              setLongitude(lng);
            }}
          />
          <div className="mt-2 grid grid-cols-2 gap-3">
            <label className="grid gap-1 text-xs text-ink/70">
              {t("纬度 (Latitude)")}
              <CoordinateInput className={`${input} font-mono`} value={latitude} onValue={setLatitude} required />
            </label>
            <label className="grid gap-1 text-xs text-ink/70">
              {t("经度 (Longitude)")}
              <CoordinateInput className={`${input} font-mono`} value={longitude} onValue={setLongitude} required />
            </label>
          </div>
          <div className="mt-3 grid gap-1.5 text-sm">
            <p role="status" className="font-medium">
              {t("店铺时区（随位置自动设置）")}：{" "}
              <span className="font-mono font-normal">{timeZone ?? t("选择位置后自动识别")}</span>
            </p>
            <p className="text-xs text-ink/50">
              {t("时区根据店铺位置自动识别，用于时间展示和规则编辑；计费统一使用 UTC。")}
            </p>
          </div>
        </div>

        <label className="grid gap-1.5 text-sm font-medium">
          <div className="flex items-center justify-between">
            <span>{t("店铺定位范围")}</span>
            <span className="text-xs font-normal text-ink/50">
              {t("30 ~ 1000 米")}
            </span>
          </div>
          <div className="relative">
            <input
              type="number"
              min={30}
              max={1000}
              className={`${input} pr-10`}
              value={radiusMeters}
              onChange={(event) => setRadiusMeters(event.target.value)}
              inputMode="numeric"
              required
            />
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-ink/50">
              {t("米")}
            </span>
          </div>
          <span className="text-xs font-normal text-ink/50">
            {t(
              "以地图标记为中心；范围内允许入场和设备操作，离场结账需确认在范围外。",
            )}
          </span>
        </label>
          </>
        )}
        <div className="flex flex-wrap justify-between gap-3">
          {back && (
            <button type="button" className={button} onClick={back}>
              {t("上一步")}
            </button>
          )}
          <button className={primary} disabled={busy || heroBusy}>
            {shop ? <Save size={18} /> : <Plus size={18} />}
            {t(busy ? "处理中…" : shop ? "保存修改" : "创建店铺")}
          </button>
        </div>
      </div>
    </form>
  );
}

function memberPermissionSummary(
  member: ShopMember,
  t: (message: string, values?: Record<string, string | number>) => string,
): string {
  if (member.role === "owner") return t("全部权限（负责人）");
  const perms = normalizeShopPermissions(member.permissions ?? []);
  const preset = matchingShopPermissionPreset(perms);
  if (preset !== "custom") {
    const found = SHOP_PERMISSION_PRESETS.find((item) => item.id === preset);
    if (found) return t(found.label);
  }
  return t("自定义 · {count} 项权限", { count: perms.length });
}

export function MembersPanel({
  shopId,
  members,
  onChanged,
}: {
  shopId: string;
  members: ShopMember[];
  onChanged: () => void | Promise<void>;
}) {
  const { t, errorText } = useI18n();
  const [memberUser, setMemberUser] = useState("");
  const [role, setRole] = useState<ShopMember["role"]>("staff");
  const [initialPreset, setInitialPreset] = useState<ShopPermissionPresetId>("none");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [draftPermissions, setDraftPermissions] = useState<ShopPermission[]>([]);
  const [savingMemberId, setSavingMemberId] = useState<string | null>(null);
  const [confirmDemoteId, setConfirmDemoteId] = useState<string | null>(null);

  const openEditor = (member: ShopMember) => {
    if (editingMemberId === member.id) {
      setEditingMemberId(null);
      return;
    }
    setConfirmDemoteId(null);
    setEditingMemberId(member.id);
    setDraftPermissions(normalizeShopPermissions(member.permissions ?? []));
    setError(null);
    setNotice(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await Api.addShopMember({
        shopId,
        user: memberUser,
        role,
        ...(role === "staff" ? { permissions: permissionsForPreset(initialPreset) } : {}),
      });
      setMemberUser("");
      setRole("staff");
      setInitialPreset("none");
      await onChanged();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "添加成员失败");
    } finally {
      setBusy(false);
    }
  };

  const changeRole = async (member: ShopMember, nextRole: "owner" | "staff") => {
    setSavingMemberId(member.id);
    setError(null);
    setNotice(null);
    try {
      await Api.addShopMember({ shopId, user: member.userId, role: nextRole });
      setConfirmDemoteId(null);
      if (editingMemberId === member.id) setEditingMemberId(null);
      await onChanged();
      setNotice(
        nextRole === "staff"
          ? t("已将「{name}」降为店员并清空权限", { name: member.displayName })
          : t("已将「{name}」设为负责人", { name: member.displayName }),
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存失败");
    } finally {
      setSavingMemberId(null);
    }
  };

  const savePermissions = async (member: ShopMember) => {
    setSavingMemberId(member.id);
    setError(null);
    setNotice(null);
    try {
      await Api.updateShopMemberPermissions(member.id, draftPermissions);
      await onChanged();
      setEditingMemberId(null);
      setNotice(t("已更新「{name}」的权限", { name: member.displayName }));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存失败");
    } finally {
      setSavingMemberId(null);
    }
  };

  return (
    <section data-tour="members-panel" className="rounded-xl border border-ink/10 bg-panel p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-semibold">{t("店铺成员与权限")}</h3>
          <p className="mt-1 text-xs leading-relaxed text-ink/55">
            {t("负责人拥有全部权限；店员可按业务域逐项授权，未授权的页面与按钮会自动隐藏。负责人降为店员时会自动收回全部权限。")}
          </p>
        </div>
      </div>
      {error && (
        <p role="alert" className="mt-3 rounded-lg border border-coral/30 bg-coral/10 px-3 py-2 text-sm text-coral">
          {errorText(error)}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-3 rounded-lg border border-mint/30 bg-mint/10 px-3 py-2 text-sm text-mint">
          {notice}
        </p>
      )}
      <form data-tour="members-invite-form" className="mt-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]" onSubmit={submit}>
        <input
          className={input}
          aria-label={t("MuNET 用户名或 ID")}
          placeholder={t("MuNET 用户名或 ID")}
          value={memberUser}
          onChange={(event) => setMemberUser(event.target.value)}
          required
        />
        <div className="flex flex-wrap items-center gap-2">
          <select
            className={`${input} !w-auto`}
            aria-label={t("店铺角色")}
            value={role}
            onChange={(event) =>
              setRole(event.target.value as ShopMember["role"])
            }
          >
            <option value="staff">{t("店员")}</option>
            <option value="owner">{t("负责人")}</option>
          </select>
          {role === "staff" && (
            <select
              className={`${input} !w-auto`}
              aria-label={t("初始权限预设")}
              value={initialPreset}
              onChange={(event) => setInitialPreset(event.target.value as ShopPermissionPresetId)}
            >
              {SHOP_PERMISSION_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {t(preset.label)}
                </option>
              ))}
            </select>
          )}
          <button
            className={button}
            disabled={busy}
          >
            {t("添加")}
          </button>
        </div>
      </form>
      <div className="bill-entry !mb-0 !p-0 mt-5 divide-y divide-ink/[0.06] overflow-hidden">
        {members.map((member) => {
          const isEditing = editingMemberId === member.id && member.role !== "owner";
          const isSaving = savingMemberId === member.id;
          const storedKey = normalizeShopPermissions(member.permissions ?? []).join(",");
          const draftKey = normalizeShopPermissions(draftPermissions).join(",");
          const dirty = isEditing && storedKey !== draftKey;
          const activePreset = isEditing ? matchingShopPermissionPreset(draftPermissions) : null;

          return (
            <div key={member.id} className="px-4 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="truncate font-medium text-ink">{member.displayName}</p>
                    <span
                      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${
                        member.role === "owner"
                          ? "bg-mint/12 text-mint"
                          : "bg-ink/[0.05] text-ink/65"
                      }`}
                    >
                      {member.role === "owner" ? t("负责人") : t("店员")}
                    </span>
                    <span className="inline-flex items-center rounded-full bg-ink/[0.04] px-2.5 py-0.5 text-xs text-ink/60">
                      {memberPermissionSummary(member, t)}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-ink/55">
                    @{member.username}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {member.role !== "owner" ? (
                    <>
                      <button
                        type="button"
                        className={`${button} !min-h-9 !px-3 !text-xs`}
                        disabled={isSaving}
                        aria-expanded={isEditing}
                        onClick={() => openEditor(member)}
                      >
                        <ShieldCheck size={14} aria-hidden="true" />
                        {t("配置权限")}
                        {isEditing ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                      </button>
                      <button
                        type="button"
                        className={`${buttonQuiet} px-2.5 py-1.5 text-xs`}
                        disabled={isSaving}
                        onClick={() => void changeRole(member, "owner")}
                      >
                        {t("设为负责人")}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className={`${buttonQuiet} px-2.5 py-1.5 text-xs`}
                      disabled={isSaving}
                      onClick={() => setConfirmDemoteId(confirmDemoteId === member.id ? null : member.id)}
                    >
                      {t("降为店员")}
                    </button>
                  )}
                  <button
                    type="button"
                    title={t("移除成员")}
                    aria-label={t("移除成员")}
                    disabled={isSaving}
                    className="focus-ring grid size-9 shrink-0 place-items-center rounded text-coral hover:bg-coral/10 disabled:opacity-50"
                    onClick={async () => {
                      setError(null);
                      setNotice(null);
                      try {
                        await Api.removeShopMember(member.id);
                        await onChanged();
                      } catch (caught) {
                        setError(caught instanceof Error ? caught.message : "保存失败");
                      }
                    }}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>

              {confirmDemoteId === member.id && member.role === "owner" && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-ink">
                  <span>
                    {t("降为店员后将立即收回「{name}」的全部权限（归零），如需继续协助管店请重新分配权限。", { name: member.displayName })}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className={`${buttonQuiet} px-2.5 py-1 text-xs`}
                      disabled={isSaving}
                      onClick={() => setConfirmDemoteId(null)}
                    >
                      {t("取消")}
                    </button>
                    <button
                      type="button"
                      className={`${button} !min-h-8 border-amber-600/40 !px-3 !py-1 !text-xs text-amber-800 dark:text-amber-300`}
                      disabled={isSaving}
                      onClick={() => void changeRole(member, "staff")}
                    >
                      {t(isSaving ? "处理中…" : "确认降为店员")}
                    </button>
                  </div>
                </div>
              )}

              {isEditing && (
                <div className="mt-4 rounded-xl border border-ink/10 bg-canvas/50 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-ink/60">{t("快捷预设")}</span>
                    <div className="flex flex-wrap gap-1.5">
                      {SHOP_PERMISSION_PRESETS.map((preset) => {
                        const selected = activePreset === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            title={t(preset.description)}
                            onClick={() => setDraftPermissions(permissionsForPreset(preset.id))}
                            className={`focus-ring rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                              selected
                                ? "border-mint bg-mint/12 text-mint"
                                : "border-ink/15 bg-panel text-ink/70 hover:bg-ink/5 hover:text-ink"
                            }`}
                          >
                            {t(preset.label)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="mt-4 grid gap-3 md:grid-cols-2">
                    {SHOP_PERMISSION_GROUPS.map((group) => (
                      <fieldset
                        key={group.id}
                        className="rounded-xl border border-ink/10 bg-panel p-3.5"
                      >
                        <legend className="sr-only">{t(group.label)}</legend>
                        <div className="mb-2.5">
                          <h4 className="text-sm font-semibold text-ink">{t(group.label)}</h4>
                          <p className="text-xs text-ink/50">{t(group.description)}</p>
                        </div>
                        <div className="space-y-2">
                          {group.permissions.map((perm) => {
                            const checked = draftPermissions.includes(perm.id);
                            return (
                              <label
                                key={perm.id}
                                className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-ink/[0.03]"
                              >
                                <input
                                  type="checkbox"
                                  className="mt-0.5 size-4 shrink-0 accent-mint"
                                  checked={checked}
                                  disabled={isSaving}
                                  onChange={(event) =>
                                    setDraftPermissions((current) =>
                                      toggleShopPermission(current, perm.id, event.target.checked),
                                    )
                                  }
                                />
                                <span className="min-w-0 flex-1">
                                  <span className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-ink">
                                    <span>{t(perm.label)}</span>
                                    {perm.sensitive && (
                                      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                        {t("敏感")}
                                      </span>
                                    )}
                                  </span>
                                  <span className="mt-0.5 block text-[11px] leading-relaxed text-ink/55">
                                    {t(perm.description)}
                                  </span>
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      </fieldset>
                    ))}
                  </div>

                  <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-ink/10 pt-3">
                    <p className="text-xs text-ink/55">
                      {t("已选 {count} 项权限；勾选管理或操作项时会自动勾选对应查看权限。", {
                        count: draftPermissions.length,
                      })}
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        className={`${button} !min-h-9 !px-3.5 !text-xs`}
                        disabled={isSaving}
                        onClick={() => setEditingMemberId(null)}
                      >
                        {t("取消")}
                      </button>
                      <button
                        type="button"
                        className={`${primary} !min-h-9 !px-4 !text-xs`}
                        disabled={isSaving || !dirty}
                        onClick={() => void savePermissions(member)}
                      >
                        <Save size={14} aria-hidden="true" />
                        {t(isSaving ? "保存中…" : "保存权限")}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
