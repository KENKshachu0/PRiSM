import { describe, expect, test } from "bun:test";
import { configChanges, describeEventEffect, type ConfigEntity } from "../src/index.js";
import { describeConfigChange } from "../src/config-changes.js";
import { capabilityShapes, haConnectionRule, locationRule, nodeShape, settingRules } from "../src/config-shapes.js";

describe("config changes", () => {
  test("tells which fields differ, and reads JSON whatever order its keys were written in", () => {
    expect(configChanges("resource", { name: "娃娃机", enabled: 1, aliases_json: "[]", updated_at: "a" },
      { name: "娃娃机 2", enabled: 1, aliases_json: "[ ]", updated_at: "b" }))
      .toEqual([{ field: "name", from: "娃娃机", to: "娃娃机 2" }]);
    expect(configChanges("capability", { config_json: '{"a":1,"b":{"x":1,"y":2}}' }, { config_json: '{"b":{"y":2,"x":1},"a":1}' })).toEqual([]);
  });

  test("tells a resource group's identity rules changing as a whole, and ignores them rewritten the same", () => {
    const rules = '[{"identityGroupIds":["vip"],"pricingConfigId":"p2"}]';
    expect(configChanges("resource_group", { identity_pricing_rules_json: "[]" }, { identity_pricing_rules_json: rules }))
      .toEqual([{ field: "identity_pricing_rules_json", to: [{ identityGroupIds: ["vip"], pricingConfigId: "p2" }] }]);
    expect(configChanges("resource_group", { identity_pricing_rules_json: rules }, { identity_pricing_rules_json: ' [ {"pricingConfigId":"p2","identityGroupIds":["vip"]} ] ' })).toEqual([]);
  });

  test("leaves a column that is not being written alone", () => {
    expect(configChanges("node", { name: "n", enabled: 1, channel: "c" }, { name: "n" })).toEqual([]);
  });

  test("says only that a secret changed, wherever it sits", () => {
    const changes = [
      ...configChanges("capability", { config_json: '{"channel":"old-channel"}', secret_json: '{"url":"sealed-old"}', credential_hash: "hash-old" },
        { config_json: '{"channel":"new-channel"}', secret_json: '{"url":"sealed-new"}', credential_hash: "hash-new" }),
      ...configChanges("ha_connection", null, { value_json: '{"id":"i","url":"http://ha","token":"sealed-token","readToken":null,"updatedAt":"t"}' }),
      ...configChanges("capability", null, { config_json: '{"nested":[{"password":"p4ss","name":"kept"}]}' }),
    ];
    expect(changes).toEqual([
      { field: "config_json.channel", secret: true, from: "***", to: "***" },
      { field: "secret_json", secret: true, from: "***", to: "***" },
      { field: "credential_hash", secret: true, from: "***", to: "***" },
      { field: "value_json.url", to: "http://ha" },
      { field: "value_json.token", secret: true, to: "***" },
      // A row with no declared shape keeps none of its values.
      { field: "config_json.nested", secret: true, to: "***" },
    ]);
    expect(JSON.stringify(changes)).not.toMatch(/sealed|hash-|-channel|p4ss/);
  });

  test("keeps of a declared shape only what it says to, and masks a key it does not declare", () => {
    const hinata = { device_id: "m1", capability: "hinata_io" };
    const changes = configChanges("capability",
      { config_json: JSON.stringify({ transport: "external", keys: [], channel: "m_old" }) },
      { config_json: JSON.stringify({ transport: "embedded", keys: [{ id: "k", name: "开始", key: 13, pin: "9999" }], channel: "m_new", privateKey: "pk-never-declared" }) },
      hinata);
    expect(changes).toEqual([
      { field: "config_json.transport", from: "external", to: "embedded" },
      { field: "config_json.keys", to: [{ id: "k", name: "开始", key: 13, pin: "***" }] },
      { field: "config_json.channel", secret: true, from: "***", to: "***" },
      { field: "config_json.privateKey", secret: true, to: "***" },
    ]);
    expect(JSON.stringify(changes)).not.toMatch(/m_old|m_new|pk-never-declared|9999/);
  });

  test("names a field too big to keep without its values", () => {
    expect(configChanges("capability", { config_json: JSON.stringify({ readOnlyNotice: "short" }) },
      { config_json: JSON.stringify({ readOnlyNotice: "长".repeat(40_000) }) }, { capability: "bot" }))
      .toEqual([{ field: "config_json.readOnlyNotice", from: "short", big: true }]);
  });

  test("tells a nested map apart as deep as the column asks", () => {
    expect(configChanges("location_settings", { value_json: '{"rssiThreshold":-75,"resources":{"a":{"mode":"none"}}}' },
      { value_json: '{"rssiThreshold":-75,"resources":{"a":{"mode":"none"},"b":{"mode":"require"}}}' }))
      .toEqual([{ field: "value_json.resources.b", to: { mode: "require" } }]);
  });

  test("reads in a log line as what was done to which thing", () => {
    const text = (record: Parameters<typeof describeEventEffect>[0]) => describeEventEffect(record).text;
    expect(text({
      kind: "config", entity: "resource", id: "r", name: "娃娃机", action: "updated", changes: [
        { field: "enabled", from: 1, to: 0 }, { field: "resource_group_id", from: "g1", to: "g2" }, { field: "name", from: "夹娃娃", to: "娃娃机" },
      ],
    })).toBe("修改资源「娃娃机」：启用 开 → 关、资源组、名称 夹娃娃 → 娃娃机");
    expect(text({
      kind: "config", entity: "capability", id: "r/hinata_io", name: "娃娃机 · 刷卡", action: "updated",
      changes: [{ field: "secret_json", secret: true }, { field: "config_json.products", from: [], to: [] }],
    })).toBe("修改能力「娃娃机 · 刷卡」：密钥改过、商品");
    // Which side had one is said, never what it was. A record kept before that reads as above.
    expect(text({
      kind: "config", entity: "shop_setting", id: "ai.model", name: "大模型", action: "updated",
      changes: [{ field: "value_json.apiKey", secret: true, from: "***", to: "***" }, { field: "value_json.clientSecret", secret: true, to: "***" }],
    })).toBe("修改设置「大模型」：接口密钥 *** → ***、应用密钥 空 → ***");
    expect(text({ kind: "config", entity: "node", id: "n", name: "控制器", action: "deleted", changes: [] })).toBe("删除硬件节点「控制器」");
  });
});

describe("every key the log can show has a name", () => {
  test("never calls a setting by the key it is stored under", () => {
    const columns: Array<[ConfigEntity, Record<string, string> | undefined, string, object]> = [
      ...Object.entries(settingRules).flatMap(([key, rule]): Array<[ConfigEntity, Record<string, string>, string, object]> =>
        "fields" in rule ? [["shop_setting", { key }, "value_json", rule.fields]] : []),
      ...Object.entries(capabilityShapes).map(([capability, fields]): [ConfigEntity, Record<string, string>, string, object] =>
        ["capability", { capability }, "config_json", fields]),
      ["node", undefined, "config_json", nodeShape],
      ["ha_connection", undefined, "value_json", haConnectionRule.fields],
      ["location_settings", undefined, "value_json", locationRule.fields],
    ];
    const unnamed = columns.flatMap(([entity, , column, fields]) => Object.entries(fields as Record<string, { log: string }>)
      .filter(([, rule]) => rule.log !== "omit")
      .filter(([field]) => describeConfigChange({ entity, name: "x", action: "updated", changes: [{ field: `${column}.${field}`, big: true }] })
        .params.fields === field)
      .map(([field]) => `${entity}.${field}`));
    expect(unnamed).toEqual([]);
  });
});
