import { expect, test } from "bun:test";
import { TTLockClient } from "../src/hardware/ttlock.js";
import { executeTTLockManagement, presentTTLockManagementResult, ttlockManagementOperations, validateTTLockManagementInput } from "../src/hardware/ttlock-management.js";
import { normalizeTTLockConnectionConfig } from "@prism/application";

function client(respond: (path: string, params: URLSearchParams) => Record<string, unknown>) {
  const calls: { path: string; params: URLSearchParams }[] = [];
  const instance = new TTLockClient({
    connection: normalizeTTLockConnectionConfig({ clientId: "test", accessToken: "token", baseUrl: "https://cnapi.ttlock.com" }),
    fetcher: async (url, init) => {
      const path = new URL(String(url)).pathname;
      const params = new URLSearchParams(String(init?.body));
      calls.push({ path, params });
      return Response.json(respond(path, params));
    },
  });
  return { instance, calls };
}

test("remote credential writes force gateway delivery, preserve zero-prefixed PINs and serialize recurring periods", async () => {
  const { instance, calls } = client(() => ({ keyboardPwdId: 10, cardId: 20 }));
  await executeTTLockManagement(instance, 42, "passcodes.add", { keyboardPwd: "001234", keyboardPwdName: "test", keyboardPwdType: 2, startDate: 0, endDate: 0 });
  expect(calls[0]!.path).toBe("/v3/keyboardPwd/add");
  expect(calls[0]!.params.get("addType")).toBe("2");
  expect(calls[0]!.params.get("lockId")).toBe("42");
  expect(calls[0]!.params.get("keyboardPwd")).toBe("001234");
  await executeTTLockManagement(instance, 42, "cards.add", { cardNumber: "1234567890", cardName: "card", cardType: 4, startDate: 1000, endDate: 2000, cyclicConfig: [{ weekDays: [1, 3], isAllDay: false, startMinutes: 480, endMinutes: 1080 }] });
  expect(calls[1]!.path).toBe("/v3/identityCard/addForReversedCardNumber");
  expect(JSON.parse(calls[1]!.params.get("cyclicConfig")!)).toEqual([{ weekDay: 1, startTime: 480, endTime: 1080 }, { weekDay: 3, startTime: 480, endTime: 1080 }]);
});

test("id-only APIs reject credentials from another lock and search every reported page before mutation", async () => {
  const { instance, calls } = client((path, params) => path === "/v3/lock/listKey"
    ? { pages: 2, list: [{ keyId: params.get("pageNo") === "1" ? 11 : 22 }] }
    : { errcode: 0 });
  await executeTTLockManagement(instance, 42, "ekeys.freeze", { keyId: 22 });
  expect(calls.map((call) => call.path)).toEqual(["/v3/lock/listKey", "/v3/lock/listKey", "/v3/key/freeze"]);
  expect(calls[2]!.params.get("keyId")).toBe("22");
  calls.length = 0;
  await expect(executeTTLockManagement(instance, 42, "ekeys.delete", { keyId: 99 })).rejects.toThrow("不属于当前门锁");
  expect(calls.every((call) => call.path === "/v3/lock/listKey")).toBe(true);
  calls.length = 0;
  await expect(executeTTLockManagement(instance, 42, "qr.delete", { qrCodeId: 99 })).rejects.toThrow("不属于当前门锁");
  expect(calls.map((call) => call.path)).toEqual(["/v3/qrCode/list"]);
});

test("management input forbids arbitrary endpoints, lock overrides, Bluetooth transport and malformed periods", () => {
  expect(() => validateTTLockManagementInput("/v3/lock/delete", {})).toThrow();
  expect(() => validateTTLockManagementInput("lock.auto_lock", { seconds: 10, lockId: 99 })).toThrow();
  expect(() => validateTTLockManagementInput("lock.auto_lock", { seconds: 10, type: 1 })).toThrow();
  expect(() => validateTTLockManagementInput("passcodes.add", { keyboardPwd: "12", keyboardPwdName: "x", keyboardPwdType: 3, startDate: 20, endDate: 10 })).toThrow();
  expect(() => validateTTLockManagementInput("passcodes.period", { keyboardPwdId: 1, startDate: 0, endDate: 0 })).toThrow();
  expect(() => validateTTLockManagementInput("working.set", { workingMode: 3 })).toThrow();
  expect(ttlockManagementOperations.some((op) => op.id === "fingerprints.add" || op.id === "fingerprints.clear")).toBe(false);
  expect(ttlockManagementOperations.some((op) => op.id === "setting.10")).toBe(false);
});

test("management results expose readable fields but never vendor access tokens, lock data or biometric templates", () => {
  const result = presentTTLockManagementResult({ list: [{ keyId: 1, keyName: "staff", lockData: "SECRET", accessToken: "SECRET", featureData: "SECRET" }], pageNo: 1, pages: 2, total: 300 });
  expect(JSON.stringify(result)).not.toContain("SECRET");
  expect(result.rows).toEqual([[{ label: "钥匙编号", value: "1" }, { label: "钥匙名称", value: "staff" }]]);
  expect(result.pages).toBe(2);
  expect(presentTTLockManagementResult({ date: 8640000000000001 }).rows[0]?.[0]?.value).toBe("8640000000000001");
});

test("a photo is uploaded as multipart, converted into a transient template, then remotely provisioned", async () => {
  const calls: string[] = [];
  const instance = new TTLockClient({
    connection: normalizeTTLockConnectionConfig({ clientId: "test", accessToken: "token", baseUrl: "https://cnapi.ttlock.com" }),
    fetcher: async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      if (path === "/v3/face/getFeatureDataByPhoto") {
        expect(init?.body).toBeInstanceOf(FormData);
        const form = init!.body as FormData;
        expect(new URL(String(url)).searchParams.get("lockId")).toBe("42");
        expect(new URL(String(url)).searchParams.get("accessToken")).toBe("token");
        expect((form.get("image") as Blob).size).toBe(300 * 1024);
        expect((form.get("image") as Blob).type).toBe("image/jpeg");
        expect(init?.headers).toBeUndefined();
        return Response.json({ featureData: "PRIVATE_FACE_TEMPLATE" });
      }
      const params = new URLSearchParams(String(init?.body));
      expect(params.get("featureData")).toBe("PRIVATE_FACE_TEMPLATE");
      expect(params.get("addType")).toBe("2");
      expect(params.has("image")).toBe(false);
      return Response.json({ faceId: 123 });
    },
  });
  const image = `data:image/jpeg;base64,${btoa("\xff\xd8\xff" + "\x00".repeat(300 * 1024 - 3))}`;
  await executeTTLockManagement(instance, 42, "faces.photo", { image, name: "staff", type: 1, startDate: 1000, endDate: 2000 });
  expect(calls).toEqual(["/v3/face/getFeatureDataByPhoto", "/v3/face/add"]);
  expect(() => validateTTLockManagementInput("faces.photo", { image: "data:image/jpeg;base64,YWJj", name: "bad", type: 1, startDate: 1000, endDate: 2000 })).toThrow();
});
