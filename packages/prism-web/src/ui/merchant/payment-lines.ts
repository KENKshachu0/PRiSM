type Translate = (message: string, values?: Record<string, string | number>) => string;

const PLATFORMS: Record<string, string> = { wechat: "微信", alipay: "支付宝" };

/**
 * The transfers a purchase's receipts showed, as its event keeps them: what staff
 * look up in their payment records. A refused purchase's may be incomplete.
 */
export function paymentLines(payments: unknown, t: Translate): string[] {
  return (Array.isArray(payments) ? payments as Array<Record<string, unknown>> : []).map((payment) => [
    t(PLATFORMS[String(payment.platform)] ?? "平台未识别"),
    typeof payment.orderNumber === "string" ? t("支付订单号 {number}", { number: payment.orderNumber }) : t("支付订单号未识别"),
    typeof payment.paymentTime === "string" ? t("支付时间 {time}", { time: payment.paymentTime.replace("T", " ") }) : t("支付时间未识别"),
    ...(typeof payment.amountCents === "number" ? [`¥${(payment.amountCents / 100).toFixed(2)}`] : []),
  ].join(" · "));
}
