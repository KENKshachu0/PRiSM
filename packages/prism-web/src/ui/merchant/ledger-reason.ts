/** Why a line of a player's asset history changed, read off the event that changed it. */
export type LedgerWhy = {
  /** Tells the changes of one event apart, such as a coupon from the payment. */
  reason: string;
  delta: number;
  event: { name: string; summary: string | null; note: string | null };
};

const EVENT_TITLES: Record<string, string> = {
  "checkout.settled": "结账",
  "gift.redeemed": "兑换码兑换",
  "gift.purchased": "充值购买",
  "kiosk.exchanged": "小卖铺兑换",
  "wallet.adjusted": "调整余额",
  "assets.adjusted": "调整资产",
  "signup.granted": "新玩家赠礼",
  "player.deleted": "删除玩家档案",
};

/** The changes within one event worth naming beside it. */
const PART_TITLES: Record<string, string> = {
  "session.settlement.coupon": "优惠券",
  "staff.checkout.recharge": "充值结账",
};

/** History carried over from before events said what they changed has only its old reason code. */
const RECORDED_TITLES: Record<string, string> = {
  ...PART_TITLES,
  "session.settlement": "结账",
  "gift.redeem": "兑换码",
  "gift.purchase": "充值购买",
  "shop.exchange": "小卖铺兑换",
  "staff.asset.grant": "发放资产",
  "admin.grant": "发放资产",
  "staff.asset.deduct": "扣款",
  "staff.asset.expire": "已过期",
  "staff.asset.revoke": "已撤销",
  "legacy.ADD_WALLET": "充值",
  "legacy.DEDUCT_WALLET": "扣款",
  "staff.player.delete": "删除档案清空",
};

export function ledgerWhy(entry: LedgerWhy, t: (message: string) => string): string[] {
  const title = EVENT_TITLES[entry.event.name];
  if (!title) {
    const reason = entry.reason.trim();
    if (!reason) return [t(entry.delta >= 0 ? "充值" : "扣款")];
    const known = RECORDED_TITLES[reason];
    return [known ? t(known) : reason];
  }
  const part = PART_TITLES[entry.reason];
  return [t(title), ...(part ? [t(part)] : []), ...[entry.event.summary, entry.event.note].filter((text): text is string => !!text)];
}
