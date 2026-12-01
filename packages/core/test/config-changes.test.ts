import { describe, expect, test } from "bun:test";
import { configChanges, describeEventEffect } from "../src/index.js";

describe("config changes", () => {
  test("tells which fields differ, and reads JSON whatever order its keys were written in", () => {
    expect(configChanges("resource", { name: "娃娃机", enabled: 1, aliases_json: "[]", updated_at: "a" },
      { name: "娃娃机 2", enabled: 1, aliases_json: "[ ]", updated_at: "b" }))
      .toEqual([{ field: "name", from: "娃娃机", to: "娃娃机 2" }]);
    expect(configChanges("capability", { config_json: '{"a":1,"b":{"x":1,"y":2}}' }, { config_json: '{"b":{"y":2,"x":1},"a":1}' })).toEqual([]);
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
      { field: "config_json.channel", secret: true },
      { field: "secret_json", secret: true },
      { field: "credential_hash", secret: true },
      { field: "value_json.url", to: "http://ha" },
      { field: "value_json.token", secret: true },
      { field: "config_json.nested", to: [{ name: "kept" }] },
    ]);
    expect(JSON.stringify(changes)).not.toMatch(/sealed|hash-|-channel|p4ss/);
  });

  test("names a field too big to keep without its values", () => {
    expect(configChanges("capability", { config_json: JSON.stringify({ text: "short" }) }, { config_json: JSON.stringify({ text: "长".repeat(40_000) }) }))
      .toEqual([{ field: "config_json.text", from: "short", big: true }]);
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
    expect(text({ kind: "config", entity: "node", id: "n", name: "控制器", action: "deleted", changes: [] })).toBe("删除硬件节点「控制器」");
  });
});
