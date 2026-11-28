/** How an asset is drawn, in the wallet and on a recharge receipt alike. */
import type { PageKeyValueIcon, PageKeyValueItem, PageTone } from "@prism/page-protocol";
import type { Translate } from "../page-text.js";

export type WalletAsset = { assetType?: string; assetCode: string };

export function walletAssetType(asset: WalletAsset): { type: string; code: string } {
  const code = asset.assetCode.trim().toLowerCase();
  const inferred = code === "paid" || code === "free" ? "currency" : "";
  return { type: (asset.assetType ?? inferred).trim().toLowerCase(), code };
}

const WALLET_TYPE_STYLES: Record<string, { icon: PageKeyValueIcon; label: string; badgeTone: PageTone }> = {
  coupon: { icon: "coupon", label: "优惠券", badgeTone: "warning" },
  pass: { icon: "pass", label: "通行证", badgeTone: "purple" },
  ticket: { icon: "ticket", label: "票券", badgeTone: "accent" },
};

export function walletAssetVisual(asset: WalletAsset, t: Translate): Pick<PageKeyValueItem, "icon" | "badge" | "badgeTone"> {
  const { type, code } = walletAssetType(asset);
  if (type === "currency") {
    if (code === "paid") return { icon: "wallet", badge: t("充值余额"), badgeTone: "success" };
    if (code === "free") return { icon: "gift", badge: t("赠送余额"), badgeTone: "accent" };
    return { icon: "coins", badge: t("余额"), badgeTone: "success" };
  }
  const style = WALLET_TYPE_STYLES[type];
  if (style) return { icon: style.icon, badge: t(style.label), badgeTone: style.badgeTone };
  return type ? { icon: "asset", badge: asset.assetType ?? type, badgeTone: "muted" } : { icon: "asset" };
}
