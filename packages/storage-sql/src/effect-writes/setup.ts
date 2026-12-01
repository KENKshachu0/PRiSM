import { assetDefinitionRow, presentRow, redeemCodeRow } from "../catalog-writes";
import { pricingEffectRow, pricingPlanRow } from "../pricing-writes";
import type { ConfigRows, ConfigRowsName, Refusal } from "./types";

export const configRows: { [Name in ConfigRowsName]: ConfigRows<Name> } = {
  config: ({ before, after }) => ({ before, after }),
  pricing_plan: ({ before, after }) => ({ before: before && pricingPlanRow(before), after: pricingPlanRow(after) }),
  pricing_effect: ({ before, after }) => ({ before: before && pricingEffectRow(before), after: pricingEffectRow(after) }),
  asset_definition: ({ before, after }) => ({ before: before && assetDefinitionRow(before), after: assetDefinitionRow(after) }),
  present: ({ before, after }) => ({ before: before && presentRow(before), after: presentRow(after) }),
  redeem_code: ({ before, after }) => ({ before: redeemCodeRow(before), after: redeemCodeRow(after) }),
  app_setting: ({ before, after }) => ({
    before: before === undefined ? null : { value_json: JSON.stringify(before) },
    after: { value_json: JSON.stringify(after) },
  }),
};

/** A config edit adds or changes a row someone else may have changed meanwhile. */
export const configRefusals: readonly Refusal[] =
  [{ when: "UNIQUE constraint failed", code: "CONFIG_CHANGED_MEANWHILE", message: "刚刚有人改过这项设置，请刷新后重试" }];
