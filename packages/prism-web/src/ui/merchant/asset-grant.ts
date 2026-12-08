export type AssetGrantInput = {
  assetType: string;
  assetCode: string;
  amount: number;
  operation: "grant" | "renew";
  validity: "permanent" | "days" | "exact";
  days?: number;
  /** A datetime-local value, interpreted in the operator browser's time zone. */
  expiresAtLocal?: string;
};

/** Build the same explicit validity contract for manual issuance and renewal. */
export function assetGrantPayload(input: AssetGrantInput, now = new Date()) {
  if (!input.assetType || !input.assetCode) throw new Error("请选择资产");
  if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error("数量必须大于零");
  if (input.assetType === "pass" && input.amount !== 1) throw new Error("通行证每次只能发放一份");
  if (input.operation === "renew" && (input.assetType !== "pass" || input.validity !== "days"))
    throw new Error("通行证续期请使用有效天数");
  const grant = {
    assetType: input.assetType,
    assetCode: input.assetCode,
    amount: input.amount,
    mergeStrategy: input.operation === "renew" ? "extend-time" as const : "stack" as const,
    activeAt: null,
    expiresAt: null as string | null,
    durationMs: undefined as number | undefined,
  };
  if (input.validity === "days") {
    const days = input.days ?? NaN;
    const duration = days * 86_400_000;
    if (!Number.isInteger(days) || days <= 0 || !Number.isSafeInteger(duration) || !Number.isFinite(new Date(now.getTime() + duration).getTime()))
      throw new Error("有效天数必须为正整数");
    if (input.operation === "renew") grant.durationMs = duration;
    else grant.expiresAt = new Date(now.getTime() + duration).toISOString();
  } else if (input.validity === "exact") {
    const expiry = new Date(input.expiresAtLocal ?? "");
    if (!Number.isFinite(expiry.getTime()) || expiry <= now) throw new Error("到期时间必须晚于当前时间");
    grant.expiresAt = expiry.toISOString();
  }
  return grant;
}
