import { appSettingName, describeConfigChange, type ConfigAction, type ConfigEntity, type ConfigFieldChange } from "../config-changes";
import { configEdit, type Saying } from "./declare";

/** What the log calls a redeem code: enough of it to tell it apart, not enough to redeem it. */
export const maskedRedeemCode = (code: string) => `…${code.slice(-Math.min(4, Math.floor(code.length / 2)))}`;

export const config = configEdit<"config">()({
  rows: "config",
  identify: ({ entity, key, name }) => ({ entity, key, name }),
});

export const pricing_plan = configEdit<"pricing_plan">()({
  rows: "pricing_plan",
  identify: ({ after }) => ({ entity: "pricing_plan", key: { id: after.id }, name: after.name }),
});

export const pricing_effect = configEdit<"pricing_effect">()({
  rows: "pricing_effect",
  identify: ({ after }) => ({ entity: "pricing_effect", key: { id: after.id }, name: after.name }),
});

export const asset_definition = configEdit<"asset_definition">()({
  rows: "asset_definition",
  identify: ({ after }) => ({ entity: "asset_definition", key: { type: after.type, code: after.code }, name: after.name }),
});

export const present = configEdit<"present">()({
  rows: "present",
  identify: ({ after }) => ({ entity: "present", key: { id: after.id }, name: after.name }),
});

export const redeem_code = configEdit<"redeem_code">()({
  rows: "redeem_code",
  identify: ({ after }) => ({ entity: "redeem_code", key: { id: after.id }, name: maskedRedeemCode(after.code) }),
});

export const app_setting = configEdit<"app_setting">()({
  rows: "app_setting",
  identify: ({ key }) => ({ entity: "shop_setting", key: { key }, name: appSettingName(key) }),
});

/** What every config edit keeps: which fields differ, never a secret's value. `id` is the row's key, joined by `/`. */
export type ConfigRecordBody = { entity: ConfigEntity; id: string; name: string; action: ConfigAction; changes: readonly ConfigFieldChange[] };

export const configRecord: Saying<ConfigRecordBody> = { label: "配置修改", describe: describeConfigChange };
