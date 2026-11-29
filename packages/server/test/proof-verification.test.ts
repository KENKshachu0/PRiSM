import {
  normalizeModelEndpoint,
  resolveChatCompletionsUrl,
  resolveModelsUrl,
  shopModelSchema,
} from "../src/resources/shop-model.js";
import { expect, test } from "bun:test";
import { validateReceipt } from "../src/resources/proof-verification.js";
const receipt = { status: "ok" as const, amountCents: 1000, platform: "wechat" as const, orderNumber: "12345678901234567890", paymentTime: "2026-11-28T23:55:00", tampering: "none" as const, orderNumberTime: "match" as const, synthid: "unavailable" as const };
const now = new Date("2026-11-28T15:20:00Z"); // Tokyo November 29, 00:20

test("dated payment is authoritative, must be within the past 30 minutes including midnight", () => {
  expect(validateReceipt(receipt, "Asia/Tokyo", now)).toEqual(receipt);
  expect(() => validateReceipt({ ...receipt, paymentTime: "2026-11-28T23:50:00" }, "Asia/Tokyo", now)).not.toThrow();
  for (const overrides of [
    { tampering: "suspected" }, { tampering: "uncertain" },
    { paymentTime: "2026-11-28T23:49:59" }, { paymentTime: "2026-11-29T00:20:01" },
    { paymentTime: "2026-11-27T23:55:00" }, { paymentTime: "2026-02-30T00:10:00" },
    { status: "invalid" },
  ]) expect(() => validateReceipt({ ...receipt, ...overrides }, "Asia/Tokyo", now)).toThrow("staff");
});
test("incomplete fields ask for a new screenshot rather than contacting staff", () => {
  for (const value of [null, { status: "incomplete" }, { ...receipt, paymentTime: undefined }, { ...receipt, paymentTime: "23:55" }, { ...receipt, orderNumber: "?" }]) {
    expect(() => validateReceipt(value, "Asia/Tokyo", now)).toThrow("重新上传");
  }
});
test("suspected tampering takes priority even if payment fields are missing", () => {
  for (const tampering of ["suspected", "uncertain"]) {
    expect(() => validateReceipt({ status: "incomplete", tampering }, "Asia/Tokyo", now)).toThrow("staff");
  }
});
test("receipts without a status bar clock are accepted when payment details are complete", () => {
  expect(() => validateReceipt(receipt, "Asia/Tokyo", now)).not.toThrow();
});
test("model configuration requires HTTPS and rejects credentials and local addresses", () => {
  for (const endpoint of ["http://example.com", "https://localhost", "https://127.0.0.1", "https://user:pass@example.com"]) expect(shopModelSchema.safeParse({ endpoint, model: "vision", apiKey: "key" }).success).toBe(false);
});

test("model endpoint normalizes base URLs and resolves completions and models paths", () => {
  expect(normalizeModelEndpoint("https://ai.neri.moe/")).toBe("https://ai.neri.moe");
  expect(normalizeModelEndpoint("https://ai.neri.moe/v1/")).toBe("https://ai.neri.moe/v1");
  expect(normalizeModelEndpoint("https://ai.neri.moe/v1/chat/completions")).toBe("https://ai.neri.moe/v1");
  expect(normalizeModelEndpoint("https://ai.neri.moe/v1/models")).toBe("https://ai.neri.moe/v1");
  expect(resolveChatCompletionsUrl("https://ai.neri.moe")).toBe("https://ai.neri.moe/v1/chat/completions");
  expect(resolveChatCompletionsUrl("https://ai.neri.moe/v1")).toBe("https://ai.neri.moe/v1/chat/completions");
  expect(resolveChatCompletionsUrl("https://ai.neri.moe/v1/chat/completions")).toBe("https://ai.neri.moe/v1/chat/completions");
  expect(resolveChatCompletionsUrl("https://ark.example.com/api/v3")).toBe("https://ark.example.com/api/v3/chat/completions");
  expect(resolveModelsUrl("https://ai.neri.moe")).toBe("https://ai.neri.moe/v1/models");
  expect(resolveModelsUrl("https://ai.neri.moe/v1")).toBe("https://ai.neri.moe/v1/models");
  expect(resolveModelsUrl("https://ark.example.com/api/v3")).toBe("https://ark.example.com/api/v3/models");
});

test("recipient keywords apply to both platforms and require visible recipient details", () => {
  const recipients = { keywords: ["月见游戏室", "SHOP-ID", "支付宝店名"] };
  expect(() => validateReceipt({ ...receipt, recipient: "收款方：月见游戏室" }, "Asia/Tokyo", now, recipients)).not.toThrow();
  expect(() => validateReceipt({ ...receipt, recipient: "ＳＨＯＰ－ＩＤ" }, "Asia/Tokyo", now, recipients)).not.toThrow();
  expect(() => validateReceipt(receipt, "Asia/Tokyo", now, recipients)).toThrow("重新上传");
  expect(() => validateReceipt({ ...receipt, recipient: "支付宝店名" }, "Asia/Tokyo", now, recipients)).not.toThrow();
  expect(() => validateReceipt({ ...receipt, platform: "alipay", recipient: "月见游戏室" }, "Asia/Tokyo", now, recipients)).not.toThrow();
  expect(() => validateReceipt({ ...receipt, recipient: "其他店铺" }, "Asia/Tokyo", now, recipients)).toThrow("staff");
});

test("an order number must agree with the payment time, and SynthID counts only when the model can check it", () => {
  expect(() => validateReceipt({ ...receipt, orderNumberTime: "mismatch" }, "Asia/Tokyo", now)).toThrow("staff");
  expect(() => validateReceipt({ ...receipt, orderNumberTime: "none" }, "Asia/Tokyo", now)).not.toThrow();
  // Leaving the comparison out is not passing it.
  expect(() => validateReceipt({ ...receipt, orderNumberTime: undefined }, "Asia/Tokyo", now)).toThrow("重新上传");
  expect(() => validateReceipt({ ...receipt, synthid: "detected" }, "Asia/Tokyo", now)).toThrow("staff");
  expect(() => validateReceipt({ status: "incomplete", synthid: "detected" }, "Asia/Tokyo", now)).toThrow("staff");
  for (const synthid of ["not_detected", "unavailable", undefined, null, "no tool"]) {
    expect(() => validateReceipt({ ...receipt, synthid }, "Asia/Tokyo", now)).not.toThrow();
  }
});
