import { describe, expect, it } from "bun:test";
import {
  mergeShopBotChats,
  normalizeShopBotChatsSettings,
  parseBotChatChannel,
} from "../src/index";

describe("bot-chats", () => {
  it("normalizes canonical channel addresses and group aliases", () => {
    expect(parseBotChatChannel("onebot:123456")).toEqual({
      channel: "onebot:123456",
      provider: "onebot",
      kind: "group",
      targetId: "123456",
    });
    expect(parseBotChatChannel("qqbot:group:G_ABC")).toEqual({
      channel: "qqbot:G_ABC",
      provider: "qqbot",
      kind: "group",
      targetId: "G_ABC",
    });
    expect(parseBotChatChannel("qqbot:private:U_1")).toEqual({
      channel: "qqbot:private:U_1",
      provider: "qqbot",
      kind: "private",
      targetId: "U_1",
    });
    expect(parseBotChatChannel("*")).toBeNull();
    expect(parseBotChatChannel("bad")).toBeNull();
    expect(parseBotChatChannel("onebot:")).toBeNull();
    expect(parseBotChatChannel("private:999")).toBeNull();
  });

  it("normalizes shop bot.chats settings, deduplicating canonical channels", () => {
    const normalized = normalizeShopBotChatsSettings({
      chats: [
        { channel: "qqbot:group:G1", name: "玩家总群" },
        { channel: "qqbot:G1", name: "重复覆盖" },
        { channel: "  onebot:888  ", name: "音游群" },
        { channel: "*" },
      ],
    });
    expect(normalized.chats.map((c) => c.channel)).toEqual(["qqbot:G1", "onebot:888"]);
    expect(normalized.chats[0]?.name).toBeTruthy();
    expect(normalized.chats[1]?.name).toBe("音游群");
  });

  it("merges configured remarks, multi-bot observations, legacy knownGroups, and references into one directory", () => {
    const merged = mergeShopBotChats({
      configured: {
        chats: [
          { channel: "qqbot:G1", name: "店员备注一" },
        ],
      },
      observed: [
        {
          channel: "qqbot:G1",
          provider: "qqbot",
          kind: "group",
          targetId: "G1",
          fetchedName: "QQ原始群名",
          lastSeenAt: "2026-12-06T08:00:00.000Z",
          botId: "bot-qq",
        },
        {
          channel: "onebot:200",
          provider: "onebot",
          kind: "group",
          targetId: "200",
          fetchedName: "OneBot大群",
          lastSeenAt: "2026-12-06T09:00:00.000Z",
          botId: "bot-koishi",
        },
      ],
      legacyKnownGroups: [
        { groupOpenId: "G2", name: "老配置群二", botId: "bot-qq" },
      ],
      referencedTargets: [
        { channel: "onebot:private:staff-1", botId: "bot-koishi" },
      ],
    });

    const g1 = merged.find((c) => c.channel === "qqbot:G1");
    expect(g1?.remark).toBe("店员备注一");
    expect(g1?.fetchedName).toBe("QQ原始群名");
    expect(g1?.displayName).toBe("QQ原始群名");
    expect(g1?.botIds).toContain("bot-qq");

    const onebotGroup = merged.find((c) => c.channel === "onebot:200");
    expect(onebotGroup?.fetchedName).toBe("OneBot大群");
    expect(onebotGroup?.displayName).toBe("OneBot大群");
    expect(onebotGroup?.botIds).toEqual(["bot-koishi"]);

    const legacyG2 = merged.find((c) => c.channel === "qqbot:G2");
    expect(legacyG2?.remark).toBe("老配置群二");
    expect(legacyG2?.displayName).toBe("老配置群二");

    const refPriv = merged.find((c) => c.channel === "onebot:private:staff-1");
    expect(refPriv?.kind).toBe("private");
  });
});
