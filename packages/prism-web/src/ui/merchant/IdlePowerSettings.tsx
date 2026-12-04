import { useEffect, useState } from "react";
import { api } from "../../api";
import { useI18n } from "../../i18n";
import { ActionForm, Field, input, useMerchant } from "./shared";

/** The shop's idle power-off rules, as the server stores them. */
export type IdleSettings = {
  shopEmpty: { enabled: boolean; minutes: number };
  device: { enabled: boolean; minutes: number; whileOccupied: "mark" | "off" };
  /** How long one `keep` holds a device on. */
  keepMinutes: number;
  devices: Record<string, { exclude?: boolean }>;
};

export const idlePath = (shopId: string, path = "") =>
  `/api/v1/merchant/idle-power${path}?shopId=${encodeURIComponent(shopId)}`;

export function useIdleSettings(shopId: string) {
  const [settings, setSettings] = useState<IdleSettings | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    api<{ settings: IdleSettings }>(idlePath(shopId))
      .then((result) => current && setSettings(result.settings))
      .catch(() => current && setSettings(null));
    return () => {
      current = false;
    };
  }, [shopId, revision]);
  return { settings, reload: () => setRevision((value) => value + 1) };
}

/**
 * Switching machines off when nobody uses them. Shop-wide: everything goes off
 * once the shop has been empty for a while. Per device: a machine that has
 * been free for the idle time is handled as the owner chooses while players
 * are in.
 */
export function IdlePowerSettings() {
  const { t } = useI18n();
  const { shopId } = useMerchant();
  const { settings, reload } = useIdleSettings(shopId);
  const [emptyOn, setEmptyOn] = useState(false);
  const [deviceOn, setDeviceOn] = useState(false);
  useEffect(() => {
    if (!settings) return;
    setEmptyOn(settings.shopEmpty.enabled);
    setDeviceOn(settings.device.enabled);
  }, [settings]);
  if (!settings) return null;
  return (
    <section className="rounded-xl border border-ink/10 bg-panel p-5">
      <h4 className="mb-1 font-semibold">{t("闲置自动关机")}</h4>
      <p className="mb-4 text-sm leading-relaxed text-ink/60">
        {t("设备无人占用即为闲置，闲置满设定时长后可自动关机。开机或延迟关机会重新计算等待时间，不产生占用；排除自动关机的设备不受影响。")}
        {" "}{t("空调根据店内无人或所有机台的闲置时间关机，不根据空调操作计时；机台恢复使用会重新计算关机时间。")}
      </p>
      <ActionForm
        label="保存闲置设置"
        done={reload}
        submit={(f) =>
          api(idlePath(shopId), {
            method: "PUT",
            body: JSON.stringify({
              shopEmpty: { enabled: emptyOn, minutes: Number(f.get("emptyMinutes")) || 15 },
              device: {
                enabled: deviceOn,
                minutes: Number(f.get("deviceMinutes")) || settings.device.minutes,
                whileOccupied: String(f.get("whileOccupied") ?? settings.device.whileOccupied),
              },
              keepMinutes: Number(f.get("keepMinutes")) || settings.keepMinutes,
            }),
          })
        }
      >
        <div className="grid gap-4">
          <label className="flex cursor-pointer items-center justify-between gap-3 text-sm">
            <span>{t("店内无人自动关机")}</span>
            <input type="checkbox" role="switch" className="admin-switch" checked={emptyOn} onChange={(e) => setEmptyOn(e.target.checked)} />
          </label>
          {emptyOn && (
            <Field label="店内无人后等待时长" unit="分钟">
              <input className={input} type="number" min="1" max="1440" name="emptyMinutes" defaultValue={settings.shopEmpty.minutes} required />
            </Field>
          )}
          <label className="flex cursor-pointer items-center justify-between gap-3 text-sm">
            <span>{t("设备闲置自动处理")}</span>
            <input type="checkbox" role="switch" className="admin-switch" checked={deviceOn} onChange={(e) => setDeviceOn(e.target.checked)} />
          </label>
          {deviceOn && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="闲置后关机等待时长" unit="分钟">
                <input className={input} type="number" min="1" max="1440" name="deviceMinutes" defaultValue={settings.device.minutes} required />
              </Field>
              <Field label="店里有人时，闲置的设备">
                <select className={input} name="whileOccupied" defaultValue={settings.device.whileOccupied}>
                  <option value="mark">{t("保持开机")}</option>
                  <option value="off">{t("闲置超时后关机")}</option>
                </select>
              </Field>
              <p className="text-sm leading-relaxed text-ink/60 sm:col-span-2">
                {t("自动关机可提前由 Bot 预告：在 Bot 的播报设置里加一条监听「闲置关机提醒」的规则，并设置提前分钟数。预告是否发送成功不影响到时关机。")}
              </p>
            </div>
          )}
          {(emptyOn || deviceOn) && (
            <div className="grid gap-2">
              <Field label="延迟关机时长" unit="分钟">
                <input className={input} type="number" min="1" max="1440" name="keepMinutes" defaultValue={settings.keepMinutes} required />
              </Field>
              <p className="text-sm leading-relaxed text-ink/60">
                {t("点「延迟关机」或发送 keep 后，设备在这段时间内不会被自动关机。")}
              </p>
            </div>
          )}
        </div>
      </ActionForm>
    </section>
  );
}
