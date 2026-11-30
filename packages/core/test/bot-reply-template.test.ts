import { expect, it } from "bun:test";
import { botMessage, botMessageText, botReplyTemplates, botAnnouncementTemplates, announcementCatalog, botReplyTemplateError, canonicalBotCommand, renderBotReplyTemplate } from "../src/index";

it("validates every catalog default and rejects unsupported or missing variables", () => {
  expect(new Set([...botReplyTemplates, ...botAnnouncementTemplates].map(item => item.key)).size).toBe(botReplyTemplates.length + botAnnouncementTemplates.length);
  for (const item of [...botReplyTemplates, ...botAnnouncementTemplates]) expect(botReplyTemplateError(item.key, item.text)).toBeNull();
  for (const text of ["{balnce}", "{balance", "{balance} {currency} {}", "<at id='all'/>", "x".repeat(2001)])
    expect(botReplyTemplateError("wallet.success", text)).not.toBeNull();
  expect(botReplyTemplateError("billing.success", "谢谢惠顾")).toContain("{receipt}");
  expect(botReplyTemplateError("lock.error", "没事了")).toContain("{reason}");
  expect(botReplyTemplateError("not.a.scene", "hello")).not.toBeNull();
});

it("substitutes once, retains player segments and falls back safely", () => {
  const player = { playerId: "p1", displayName: "小明{result}", identities: [] };
  const result = botMessage(player, "：已入场");
  const rendered = renderBotReplyTemplate("login.behalf", { "login.behalf": "欢迎！{result}" }, result, { result });
  expect(rendered[1]).toEqual({ player });
  expect(botMessageText(rendered)).toBe("欢迎！小明{result}：已入场");
  for (const templates of [undefined, {}, { "login.behalf": "  " }, { "login.behalf": "{unknown}" }] as Array<Record<string, string> | undefined>)
    expect(renderBotReplyTemplate("login.behalf", templates, result, { result })).toEqual(result);
  expect(renderBotReplyTemplate("login.behalf", { "login.behalf": "{result}" }, result)).toEqual(result);
  expect(canonicalBotCommand("入场")).toBe("login");
  expect(canonicalBotCommand("prism.bind")).toBe("bind");
  expect(canonicalBotCommand("table")).toBe("上桌");
  expect(canonicalBotCommand("mahjong")).toBe("上桌");
});

it("covers every announcement in the catalog, including both idle reminder reasons", () => {
  for (const item of announcementCatalog)
    expect(botAnnouncementTemplates.some(template => template.key.startsWith(`announce.${item.key}.`))).toBe(true);
  expect(botReplyTemplateError("announce.card.consumed.message", "{device}：{player}")).toBeNull();
  // Any of an announcement's variables may be left out, and only its own may be used.
  expect(botReplyTemplateError("announce.coin.sent.message", "有人投币了")).toBeNull();
  expect(botReplyTemplateError("announce.coin.sent.message", "{player} 投了 {coins} 枚币")).toBeNull();
  expect(botReplyTemplateError("announce.coin.sent.message", "{bill}")).toContain("未知变量");
  expect(botReplyTemplateError("announce.idle.reminder.shop_empty", "快关机了")).toContain("{minutes}");
});

it("previews each refusal with a reason it really meets, and a refused checkout with the bill it fell short of", () => {
  const samples = (key: string) => botAnnouncementTemplates.find(template => template.key === `announce.${key}.message`)!.samples;
  expect(samples("entry.refused").reason).toBe("当前不在营业时段");
  expect(samples("checkout.refused").bill).toStartWith("⛔ 结账失败：余额不足");
  expect(samples("checkout.refused").bill).not.toContain("结算账单");
  // A settled checkout still reads as its bill.
  expect(samples("checkout.settled").bill).toStartWith("🧾 结算账单");

  // Every event template exposes Chinese parameter labels matching its samples.
  const doorRecord = botAnnouncementTemplates.find((tpl) => tpl.key === "announce.door.record.message")!;
  expect(doorRecord.paramLabels?.method).toBe("开锁方式");
  expect(doorRecord.paramLabels?.battery).toBe("电量");
  expect(Object.keys(doorRecord.samples)).toEqual(["player", "device", "where", "method", "actor", "result", "battery"]);
});
