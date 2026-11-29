/** Remote lock operations supported by TTLock Cloud V3. No Bluetooth-sync-only APIs. */
import { z } from "zod";
import { TTLockApiError, type TTLockClient } from "./ttlock.js";

export type TTLockManagementField = {
  key: string;
  label: string;
  kind: "text" | "password" | "number" | "datetime" | "select" | "schedule" | "image";
  required?: boolean;
  min?: number;
  max?: number;
  pattern?: string;
  options?: { value: number; label: string }[];
};
export type TTLockManagementOperation = {
  id: string;
  group: string;
  label: string;
  readOnly?: boolean;
  asyncDelivery?: boolean;
  destructive?: boolean;
  confirmWhen?: { field: string; value: number };
  fields: TTLockManagementField[];
};
type Operation = TTLockManagementOperation & {
  endpoint: string;
  fixed?: Record<string, string | number>;
  scope?: { list: string; id: string };
  scheduleFormat?: "days" | "periods";
};
const number = (key: string, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): TTLockManagementField => ({ key, label, kind: "number", required: true, min, max });
const text = (key: string, label: string, required = true): TTLockManagementField => ({ key, label, kind: "text", required, max: 100 });
const pin = (key: string, label: string): TTLockManagementField => ({ key, label, kind: "password", required: true, pattern: "^[0-9]{4,9}$", min: 4, max: 9 });
const select = (key: string, label: string, values: [number, string][]): TTLockManagementField => ({ key, label, kind: "select", required: true, options: values.map(([value, label]) => ({ value, label })) });
const id = (key: string, label = "编号") => number(key, label, 1);
const period: TTLockManagementField[] = [
  { key: "startDate", label: "生效时间", kind: "datetime", required: true },
  { key: "endDate", label: "失效时间", kind: "datetime", required: true },
];
const schedule = (max = 1): TTLockManagementField => ({ key: "cyclicConfig", label: "每周有效时段", kind: "schedule", max });
const page = [number("pageNo", "页码", 1), number("pageSize", "每页条数", 1, 200)];
const onOff = [[1, "开启"], [2, "关闭"]] satisfies [number, string][];
const operations: Operation[] = [];
function add(id: string, group: string, label: string, endpoint: string, fields: TTLockManagementField[] = [], extra: Partial<Operation> = {}) {
  operations.push({ id, group, label, endpoint: `/v3/${endpoint}`, fields, ...extra });
}

add("clock.read", "门锁设置", "读取门锁时间", "lock/queryDate", [], { readOnly: true });
add("clock.sync", "门锁设置", "校准门锁时间", "lock/updateDate");
add("lock.rename", "门锁设置", "修改云端门锁名称", "lock/rename", [text("lockAlias", "门锁名称")]);
add("lock.auto_lock", "门锁设置", "自动闭锁时间", "lock/setAutoLockTime", [number("seconds", "延迟秒数（0 为关闭）", 0, 86400)], { fixed: { type: 2 } });
add("lock.admin_password", "门锁设置", "修改管理员密码", "lock/changeAdminKeyboardPwd", [pin("password", "新管理员密码")], { fixed: { changeType: 2 } });
for (const [setting, label, choices] of [
  [2, "反锁", onOff], [3, "防撬报警", onOff], [4, "重置按钮", onOff], [6, "门锁声音", onOff],
  [7, "开门方向", [[1, "左开"], [2, "右开"]]], [8, "音量", [1, 2, 3, 4, 5].map((v) => [v, String(v)])],
] as [number, string, [number, string][]][]) {
  add(`setting.${setting}`, "门锁设置", label, "lock/updateSetting", [select("value", label, choices)], { fixed: { type: setting, changeType: 2 } });
  if ([2, 3, 4, 7].includes(setting)) add(`setting.${setting}.read`, "门锁设置", `查询${label}`, "lock/querySetting", [], { readOnly: true, fixed: { type: setting } });
}
add("setting.door_alarm", "门锁设置", "门未关报警延迟", "lock/updateSetting", [number("value", "延迟秒数（0 为关闭）", 0, 86400)], { fixed: { type: 11, changeType: 2 } });
add("working.read", "门锁设置", "查询工作时段", "lock/getWorkingMode", [], { readOnly: true });
add("working.set", "门锁设置", "设置工作时段", "lock/configWorkingMode", [select("workingMode", "工作模式", [[1, "全天工作"], [2, "全天不工作"], [3, "自定义时段"]]), schedule(5)], { fixed: { type: 2 }, scheduleFormat: "periods" });
add("passage.read", "门锁设置", "查询常开时段", "lock/getPassageModeConfiguration", [], { readOnly: true });
add("passage.set", "门锁设置", "设置多时段常开与自动开锁", "lock/configurePassageMode", [select("passageMode", "常开模式", onOff), select("autoUnlock", "时段开始自动开锁", onOff), schedule(5)], { fixed: { type: 2 }, scheduleFormat: "periods" });
add("alarm.read", "门锁设置", "查询非法尝试报警设置", "lock/getExtraSetting", [], { readOnly: true, fixed: { type: 1 } });
add("alarm.set", "门锁设置", "设置非法尝试报警", "lock/updateUnauthorizedAttemptAlert", [
  select("unauthorizedAttemptAlertFlag", "非法尝试报警", [[1, "开启"], [0, "关闭"]]),
  number("unauthorizedAttemptAlertCount", "连续失败次数", 0, 100), number("unauthorizedAttemptAlertLockTime", "锁定秒数", 0, 86400),
  ...[ ["Pwd", "密码"], ["Card", "IC 卡"], ["Fingerprint", "指纹"] ].map(([key, label]) => select(`unauthorizedAttemptAlert${key}`, label!, [[1, "开启"], [0, "关闭"]])),
], { fixed: { type: 2 } });

add("passcodes.list", "密码", "密码列表", "lock/listKeyboardPwd", page, { readOnly: true, fixed: { orderBy: 1 } });
add("passcodes.add", "密码", "添加自定义密码", "keyboardPwd/add", [pin("keyboardPwd", "密码"), text("keyboardPwdName", "名称"), select("keyboardPwdType", "有效类型", [[2, "永久"], [3, "限时"]]), ...period], { fixed: { addType: 2 } });
add("passcodes.generate", "密码", "生成随机密码", "keyboardPwd/get", [text("keyboardPwdName", "名称"), select("keyboardPwdType", "有效类型", [[1, "单次"], [2, "永久"], [3, "限时"], [4, "清除其他密码"], [5, "周末循环"], [6, "每天循环"], [7, "工作日循环"], ...["周一", "周二", "周三", "周四", "周五", "周六", "周日"].map((day, i) => [8 + i, `${day}循环`] as [number, string])]), ...period], { destructive: true, confirmWhen: { field: "keyboardPwdType", value: 4 } });
add("passcodes.rename", "密码", "密码改名", "keyboardPwd/change", [id("keyboardPwdId"), text("keyboardPwdName", "新名称")]);
add("passcodes.password", "密码", "修改密码", "keyboardPwd/change", [id("keyboardPwdId"), pin("newKeyboardPwd", "新密码")], { fixed: { changeType: 2 } });
add("passcodes.period", "密码", "修改密码有效期", "keyboardPwd/change", [id("keyboardPwdId"), ...period], { fixed: { changeType: 2 } });
add("passcodes.delete", "密码", "删除密码", "keyboardPwd/delete", [id("keyboardPwdId")], { fixed: { deleteType: 2 }, destructive: true });

add("passcodes.delete_by_code", "密码", "按密码内容删除", "keyboardPwd/deleteByCode", [pin("keyboardPwd", "要删除的密码")], { fixed: { deleteType: 2 }, destructive: true });
add("cards.add", "IC 卡", "远程添加 IC 卡", "identityCard/addForReversedCardNumber", [
  { ...text("cardNumber", "卡号（十进制）"), max: 20, pattern: "^[0-9]{1,20}$" }, text("cardName", "名称"),
  select("cardType", "有效类型", [[1, "普通"], [4, "每周循环"]]), ...period, schedule(),
], { fixed: { addType: 2 } });
add("cards.add_original", "IC 卡", "按原字节序添加 IC 卡", "identityCard/add", operations.find((op) => op.id === "cards.add")!.fields, { fixed: { addType: 2 } });
for (const [group, label, api, idKey, nameKey] of [
  ["cards", "IC 卡", "identityCard", "cardId", "cardName"],
  ["fingerprints", "指纹", "fingerprint", "fingerprintId", "fingerprintName"],
  ["faces", "人脸", "face", "faceId", "name"],
] as const) {
  add(`${group}.list`, label, `${label}列表`, `${api}/list`, page, { readOnly: true, fixed: { orderBy: 1 } });
  add(`${group}.rename`, label, `${label}改名`, `${api}/rename`, [id(idKey), text(nameKey, "新名称")]);
  add(`${group}.period`, label, `修改${label}有效期`, `${api}/changePeriod`, [id(idKey), ...period, schedule()], { fixed: { [api === "face" ? "type" : "changeType"]: 2 } });
  add(`${group}.delete`, label, `删除${label}`, `${api}/delete`, [id(idKey)], { fixed: { [api === "face" ? "type" : "deleteType"]: 2 }, destructive: true });
}
add("faces.add", "人脸", "远程下发人脸照片", "face/add", [
  text("name", "名称"), { ...text("url", "照片 HTTPS 地址"), max: 2048, pattern: "^https://" },
  ...period, select("type", "有效类型", [[1, "普通"], [4, "每周循环"]]), schedule(),
], { fixed: { addType: 2 } });
add("faces.feature", "人脸", "远程下发人脸特征", "face/add", [text("name", "名称"), { ...text("featureData", "人脸特征数据"), kind: "password", max: 100000 }, ...period, select("type", "有效类型", [[1, "普通"], [4, "每周循环"]]), schedule()], { fixed: { addType: 2 } });

add("faces.photo", "人脸", "上传照片并远程下发人脸", "face/add", [text("name", "名称"), { key: "image", label: "人脸照片（JPG/PNG/BMP，300KB–2MB）", kind: "image", required: true }, ...period, select("type", "有效类型", [[1, "普通"], [4, "每周循环"]]), schedule()], { fixed: { addType: 2 } });

add("ekeys.list", "电子钥匙", "电子钥匙列表", "lock/listKey", page, { readOnly: true, fixed: { orderBy: 1 } });
add("ekeys.send", "电子钥匙", "发送电子钥匙", "key/send", [text("receiverUsername", "接收方 TTLock 账号"), text("keyName", "钥匙名称"), ...period, select("remoteEnable", "允许远程开锁", onOff), select("keyRight", "管理权限", [[0, "普通钥匙"], [1, "授权管理员"]])]);
const ekeyScope = { list: "lock/listKey", id: "keyId" };
for (const [action, label, endpoint] of [["delete", "删除", "delete"], ["freeze", "冻结", "freeze"], ["unfreeze", "解冻", "unfreeze"], ["authorize", "授权管理", "authorize"], ["unauthorize", "取消管理权限", "unauthorize"]]) {
  add(`ekeys.${action}`, "电子钥匙", `${label}电子钥匙`, `key/${endpoint}`, [id("keyId")], { scope: ekeyScope, destructive: action !== "unfreeze" });
}
add("ekeys.rename", "电子钥匙", "修改钥匙名称与远程权限", "key/update", [id("keyId"), text("keyName", "新名称"), select("remoteEnable", "允许远程开锁", onOff)], { scope: ekeyScope });
add("ekeys.period", "电子钥匙", "修改钥匙有效期", "key/changePeriod", [id("keyId"), ...period], { scope: ekeyScope });
add("ekeys.link", "电子钥匙", "获取钥匙开锁链接", "key/getUnlockLink", [id("keyId")], { readOnly: true, scope: ekeyScope });

add("qr.list", "二维码", "二维码列表", "qrCode/list", page, { readOnly: true });
const qrFields = [text("name", "名称"), select("type", "有效类型", [[1, "限时"], [2, "永久"], [4, "每周循环"]]), ...period, number("refreshTime", "刷新间隔（分钟）", 1, 1440), schedule()];
add("qr.add", "二维码", "添加云端随机二维码", "qrCode/add", qrFields, { fixed: { addType: 0 } });
add("qr.custom", "二维码", "远程下发自定义二维码", "qrCode/add", [...qrFields, number("qrCodeNumber", "二维码数值", 65535, 4294967295)], { fixed: { addType: 2 } });
const qrScope = { list: "qrCode/list", id: "qrCodeId" };
add("qr.update", "二维码", "修改二维码", "qrCode/update", [id("qrCodeId"), ...qrFields], { fixed: { changeType: 2 }, scope: qrScope });
add("qr.data", "二维码", "获取二维码内容", "qrCode/getData", [id("qrCodeId")], { readOnly: true, scope: qrScope });
add("qr.delete", "二维码", "删除二维码", "qrCode/delete", [id("qrCodeId")], { fixed: { deleteType: 2 }, destructive: true });
add("qr.clear", "二维码", "清空二维码", "qrCode/clear", [], { fixed: { type: 2 }, destructive: true });

add("palms.list", "掌静脉", "掌静脉列表", "palmVein/list", page, { readOnly: true });
const palmScope = { list: "palmVein/list", id: "id" };
add("palms.rename", "掌静脉", "掌静脉改名", "palmVein/rename", [id("id"), text("name", "新名称")], { scope: palmScope });
add("palms.period", "掌静脉", "修改掌静脉有效期", "palmVein/changePeriod", [id("id"), ...period, schedule()], { fixed: { type: 2 }, scope: palmScope });
add("palms.delete", "掌静脉", "删除掌静脉", "palmVein/delete", [id("id")], { fixed: { type: 2 }, scope: palmScope, destructive: true });
add("remotes.list", "遥控器", "遥控器列表", "remote/list", page, { readOnly: true });
add("remotes.update", "遥控器", "修改遥控器名称与有效期", "remote/update", [id("remoteId"), text("name", "名称"), ...period, schedule()], { fixed: { changeType: 2 }, scope: { list: "remote/list", id: "remoteId" } });
add("keypads.list", "配件", "无线键盘列表", "wirelessKeypad/list", page, { readOnly: true });
add("sensors.read", "配件", "查询门磁", "doorSensor/query", [], { readOnly: true });
add("sensors.rename", "配件", "门磁改名", "doorSensor/update", [id("doorSensorId"), text("name", "新名称")], { scope: { list: "doorSensor/query", id: "doorSensorId" } });
add("keypads.rename", "配件", "无线键盘改名", "wirelessKeypad/rename", [id("wirelessKeypadId"), text("wirelessKeypadName", "新名称")], { scope: { list: "wirelessKeypad/list", id: "wirelessKeypadId" } });
add("sensors.records", "配件", "门磁开关记录", "doorSensor/listRecord", page, { readOnly: true });

for (const [source, id, label, fixed] of [
  ["qr.update", "qr.update_cloud", "修改云端随机二维码", { changeType: 0 }],
  ["qr.delete", "qr.delete_cloud", "删除云端随机二维码", { deleteType: 0 }],
  ["qr.clear", "qr.clear_cloud", "清空云端随机二维码", { type: 0 }],
  ["passcodes.add", "passcodes.add_async", "Wi-Fi 唤醒后添加自定义密码", { addType: 4 }],
  ["palms.period", "palms.period_async", "Wi-Fi 唤醒后修改掌静脉有效期", { type: 4 }],
  ["palms.delete", "palms.delete_async", "Wi-Fi 唤醒后删除掌静脉", { type: 4 }],
] as const) {
  const sourceSpec = operations.find((op) => op.id === source)!;
  operations.push({ ...sourceSpec, id, label, fixed, ...(Object.values(fixed).includes(4) ? { asyncDelivery: true } : {}) });
}

for (const op of operations) {
  if (op.fields.some((field) => field.key === "keyboardPwdId")) op.scope = { list: "lock/listKeyboardPwd", id: "keyboardPwdId" };
  for (const [field, list] of [["cardId", "identityCard/list"], ["fingerprintId", "fingerprint/list"], ["faceId", "face/list"], ["qrCodeId", "qrCode/list"]]) {
    if (op.fields.some((one) => one.key === field)) op.scope = { list: list!, id: field! };
  }
}

export const ttlockManagementOperations: readonly TTLockManagementOperation[] = operations.map(({ endpoint: _endpoint, fixed: _fixed, scope: _scope, scheduleFormat: _format, ...publicSpec }) => publicSpec);
export function ttlockManagementOperation(id: string): Operation | undefined {
  return operations.find((op) => op.id === id);
}
const timeSlot = z.object({
  weekDays: z.array(z.number().int().min(1).max(7)).min(1).max(7).refine((days) => new Set(days).size === days.length),
  startMinutes: z.number().int().min(0).max(1439),
  endMinutes: z.number().int().min(1).max(1440),
  isAllDay: z.boolean(),
}).strict().refine((slot) => slot.isAllDay || slot.endMinutes > slot.startMinutes, "时段结束时间必须晚于开始时间");

export function validateTTLockManagementInput(command: string, input: unknown): Record<string, unknown> {
  const op = ttlockManagementOperation(command);
  if (!op) throw new z.ZodError([{ code: "custom", path: ["command"], message: "不支持这个门锁操作" }]);
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const field of op.fields) {
    let schema: z.ZodTypeAny;
    if (field.kind === "image") schema = z.string().max(3000000).regex(/^data:image\/(jpeg|png|bmp);base64,[A-Za-z0-9+/]+=*$/).refine((data) => {
      try {
        const binary = atob(data.split(",")[1]!);
        if (binary.length < 300 * 1024 || binary.length > 2 * 1024 * 1024) return false;
        return data.startsWith("data:image/jpeg;") ? binary.startsWith("\xff\xd8\xff") : data.startsWith("data:image/png;") ? binary.startsWith("\x89PNG\r\n\x1a\n") : binary.startsWith("BM");
      } catch { return false; }
    }, "请选择 300KB–2MB 的 JPG、PNG 或 BMP 照片");
    else if (field.kind === "schedule") schema = z.array(timeSlot).min(1).max(field.max ?? 1);
    else if (field.kind === "number" || field.kind === "datetime") schema = z.number().int().min(field.min ?? 0).max(field.max ?? (field.kind === "datetime" ? 8640000000000000 : Number.MAX_SAFE_INTEGER));
    else if (field.kind === "select") schema = z.number().refine((value) => field.options!.some((option) => option.value === value), "无效选项");
    else {
      let string = z.string().min(field.min ?? 1).max(field.max ?? 100);
      if (field.pattern) string = string.regex(new RegExp(field.pattern));
      schema = string;
    }
    shape[field.key] = field.required ? schema : schema.optional();
  }
  const data = z.object(shape).strict().parse(input);
  if (typeof data.startDate === "number" && typeof data.endDate === "number") {
    const permanent = data.startDate === 0 && data.endDate === 0;
    if (!permanent && (data.startDate <= 0 || data.endDate <= data.startDate)) throw new z.ZodError([{ code: "custom", path: ["endDate"], message: "失效时间必须晚于生效时间" }]);
    if (permanent && (data.keyboardPwdType === 3 || data.type === 1 && command.startsWith("qr.") || command.endsWith(".period") && !command.startsWith("ekeys."))) throw new z.ZodError([{ code: "custom", path: ["startDate"], message: "此操作需要有效的起止时间" }]);
  }
  if ((data.workingMode === 3 || data.passageMode === 1 || data.cardType === 4 || data.type === 4) && !data.cyclicConfig) throw new z.ZodError([{ code: "custom", path: ["cyclicConfig"], message: "请设置每周有效时段" }]);
  return data;
}

/** Id-only vendor APIs must prove membership in the authorized lock before any side effect. */
export async function executeTTLockManagement(client: TTLockClient, lockId: number, command: string, input: unknown) {
  const op = ttlockManagementOperation(command);
  const data = validateTTLockManagementInput(command, input);
  if (!op) throw new TTLockApiError("不支持这个门锁操作");
  if (op.scope) {
    let found = false;
    for (let pageNo = 1; pageNo <= 100; pageNo++) {
      const response = await client.remoteRequest(`/v3/${op.scope.list}`, lockId, { pageNo, pageSize: 200, orderBy: 1 });
      const list = Array.isArray(response.list) ? response.list : op.scope.id in response ? [response] : [];
      found = list.some((item) => typeof item === "object" && item !== null && String((item as Record<string, unknown>)[op.scope!.id]) === String(data[op.scope!.id]));
      if (found || (typeof response.pages === "number" ? pageNo >= response.pages : list.length < 200)) break;
    }
    if (!found) throw new TTLockApiError("这个编号不属于当前门锁");
  }
  const params: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === "image") continue;
    if (key === "cyclicConfig") {
      const slots = value as z.infer<typeof timeSlot>[];
      params[key] = JSON.stringify(op.scheduleFormat === "periods"
        ? slots.map((slot) => ({ isAllDay: slot.isAllDay ? 1 : 2, startTime: slot.startMinutes, endTime: slot.endMinutes, weekDays: slot.weekDays }))
        : slots.flatMap((slot) => slot.weekDays.map((weekDay) => ({ weekDay, startTime: slot.isAllDay ? 0 : slot.startMinutes, endTime: slot.isAllDay ? 1440 : slot.endMinutes }))));
    } else params[key] = value as string | number;
  }
  if (command === "faces.photo") {
    const dataUrl = data.image as string;
    const binary = atob(dataUrl.split(",")[1]!);
    const photo = new Blob([Uint8Array.from(binary, (char) => char.charCodeAt(0))], { type: dataUrl.slice(5, dataUrl.indexOf(";")) });
    params.featureData = await client.getFaceFeatureData(lockId, photo);
  }
  return client.remoteRequest(op.endpoint, lockId, { ...params, ...op.fixed });
}

const resultLabels: Record<string, string> = {
  keyboardPwdId: "密码编号", keyboardPwdName: "密码名称", keyboardPwd: "密码", keyboardPwdType: "密码类型",
  cardId: "IC 卡编号", cardName: "IC 卡名称", cardNumber: "卡号", cardType: "IC 卡类型",
  fingerprintId: "指纹编号", fingerprintName: "指纹名称", faceId: "人脸编号", id: "编号", name: "名称",
  wirelessKeypadName: "无线键盘名称",
  keyId: "钥匙编号", keyName: "钥匙名称", keyStatus: "钥匙状态", keyRight: "管理权限", remoteEnable: "远程开锁权限",
  username: "账号", receiverUsername: "接收账号", senderUsername: "发送账号",
  qrCodeId: "二维码编号", qrCodeNumber: "二维码数值", qrCode: "二维码内容", qrCodeData: "二维码内容", qrCodeContent: "二维码内容",
  link: "访问链接", url: "访问地址", keyUrl: "开锁链接", remoteId: "遥控器编号", wirelessKeypadId: "无线键盘编号",
  doorSensorId: "门磁编号", sensorState: "门磁状态", status: "状态", type: "类型", value: "设置值", date: "门锁时间",
  lockDate: "发生时间", serverDate: "云端时间", startDate: "生效时间", endDate: "失效时间", createDate: "创建时间",
  recordId: "记录编号", recordType: "记录类型", success: "是否成功", mac: "硬件地址", number: "设备序列号", version: "固件版本", doorNotClosedWarningTime: "未关门报警秒数",
  faceImageSize: "人脸照片大小（KB）", faceImageHeight: "照片高度", faceImageWidth: "照片宽度", faceImageType: "照片格式", wifiFirmwareRevision: "Wi-Fi 固件版本",
  electricQuantity: "电量（%）", lockAlias: "门锁名称", workingMode: "工作模式", passageMode: "常开模式", autoUnlock: "自动开锁",
  refreshTime: "刷新间隔（分钟）", unauthorizedAttemptAlertFlag: "非法尝试报警", unauthorizedAttemptAlertCount: "连续失败次数",
  unauthorizedAttemptAlertLockTime: "锁定秒数", unauthorizedAttemptAlertPwd: "密码报警", unauthorizedAttemptAlertCard: "IC 卡报警", unauthorizedAttemptAlertFingerprint: "指纹报警",
};
const dateKeys = new Set(["date", "lockDate", "serverDate", "startDate", "endDate", "createDate"]);
export function presentTTLockManagementResult(result: Record<string, unknown>) {
  const row = (source: Record<string, unknown>) => Object.entries(source).flatMap(([key, value]) => {
    if (key === "cyclicConfig" && Array.isArray(value)) {
      const days = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
      const clock = (minutes: unknown) => typeof minutes === "number" ? `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}` : "";
      return [{ label: "每周有效时段", value: value.map((slot) => {
        if (!slot || typeof slot !== "object") return "";
        const weekdays = Array.isArray(slot.weekDays) ? slot.weekDays : [slot.weekDay];
        return `${weekdays.map((day: number) => days[day - 1] ?? "").join("、")} ${slot.isAllDay === 1 ? "全天" : `${clock(slot.startTime)}–${clock(slot.endTime)}`}`;
      }).filter(Boolean).join("；") }];
    }
    if (!resultLabels[key] || value === null || value === undefined || typeof value === "object") return [];
    return [{ label: resultLabels[key]!, value: dateKeys.has(key) && typeof value === "number" ? (value === 0 ? "永久" : (Number.isFinite(value) && Math.abs(value) <= 8640000000000000 ? new Date(value).toISOString() : String(value))) : String(value) }];
  });
  const sources = Array.isArray(result.list) ? result.list.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [result];
  return {
    rows: sources.map(row).filter((fields) => fields.length > 0),
    ...(typeof result.pageNo === "number" ? { pageNo: result.pageNo } : {}),
    ...(typeof result.pages === "number" ? { pages: result.pages } : {}),
    ...(typeof result.total === "number" ? { total: result.total } : {}),
  };
}
