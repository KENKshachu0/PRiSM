import { useState } from "react";
import { ArrowRight, Gift, Package, Plus, Store, Trash2, X } from "lucide-react";
import type { ShopAsset, ShopProduct } from "../../api";
import { useI18n } from "../../i18n";
import { Field, button, buttonQuiet, input, staffMessage, useResource, useStaffApi, type Asset } from "./shared";

type Props = {
  products: ShopProduct[];
  onChange: (products: ShopProduct[]) => void;
  /** The saved resource: stock is set on what it sells already. */
  saved?: { id: string; products: ShopProduct[]; stock: Record<string, number> };
  onStockChanged?: () => void;
};
const smallButton = `${buttonQuiet} !min-h-8 !px-2.5 !py-1.5 !text-xs`;
const assetKey = (type: string, code: string) => JSON.stringify([type, code]);

function AssetRows({ items, assets, onChange, label }: {
  items: ShopAsset[]; assets: Asset[]; onChange: (items: ShopAsset[]) => void; label: string;
}) {
  const { t } = useI18n();
  return <div className="grid gap-2">
    {items.map((item, index) => {
      const update = (patch: Partial<ShopAsset>) => onChange(items.map((a, i) => i === index ? { ...a, ...patch } : a));
      const selected = assetKey(item.assetType, item.assetCode);
      return <div key={index} className="grid grid-cols-[minmax(0,1fr)_6rem_2rem] items-end gap-2">
        <Field label={t("资产")}>
          <select className={input} aria-label={`${label} ${index + 1}`} required value={item.assetCode ? selected : ""} onChange={e => {
            const [assetType, assetCode] = JSON.parse(e.target.value) as [string, string];
            update({ assetType, assetCode });
          }}>
            <option value="" disabled>{t("选择资产")}</option>
            {item.assetCode && !assets.some(a => assetKey(a.type, a.code) === selected) && <option value={selected}>{t("资产已不可用")}</option>}
            {assets.filter(a => a.status !== "archived" || assetKey(a.type, a.code) === selected).map(a =>
              <option key={assetKey(a.type, a.code)} value={assetKey(a.type, a.code)}>{a.name}{a.type === "currency" ? t("（元）") : ""}</option>)}
          </select>
        </Field>
        <Field label={t("数量")}>
          <input className={`${input} tabular-nums`} aria-label={`${label}数量 ${index + 1}`} type="number" min={item.assetType === "currency" ? "0.01" : "1"} step={item.assetType === "currency" ? "0.01" : "1"} required value={item.quantity} onChange={e => update({ quantity: Number(e.target.value) })} />
        </Field>
        <button type="button" className="mb-1 grid size-9 place-items-center rounded-xl text-ink/40 hover:bg-coral/10 hover:text-coral" aria-label={t("移除资产")} onClick={() => onChange(items.filter((_, i) => i !== index))}><X size={15} /></button>
      </div>;
    })}
    <button type="button" className={`${smallButton} justify-self-start`} onClick={() => onChange([...items, { assetType: "", assetCode: "", quantity: 1 }])}><Plus size={14} />{t("添加资产")}</button>
  </div>;
}

/** What is left of one product. Changed on its own, at once, since sales change it while this is open. */
function StockControl({ resourceId, productId, left, onChange }: {
  resourceId: string; productId: string; left: number | undefined; onChange: (stock: Record<string, number>) => void;
}) {
  const { t } = useI18n();
  const request = useStaffApi();
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const entered = /^\d+$/.test(amount) ? Number(amount) : null;
  const send = async (change: { add: number } | { set: number | null }) => {
    setBusy(true);
    setError("");
    try {
      const result = await request<{ stock: Record<string, number> }>(`resources/${resourceId}/stock`, "POST", { productId, ...change });
      setAmount("");
      onChange(result.stock);
    } catch (caught) {
      setError(caught instanceof Error ? staffMessage(caught) : t("操作失败"));
    } finally {
      setBusy(false);
    }
  };
  return <div className="grid gap-2">
    <p className="text-sm">{left === undefined ? t("不限量") : left === 0 ? t("已售罄") : t("剩余 {count} 件", { count: left })}</p>
    <div className="flex flex-wrap items-center gap-2">
      <input className={`${input} !w-24 tabular-nums`} aria-label={t("库存数量")} inputMode="numeric" placeholder={t("数量")} value={amount}
        onChange={e => setAmount(e.target.value)} onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }} />
      {left !== undefined && <button type="button" className={smallButton} disabled={busy || !entered} onClick={() => void send({ add: entered! })}><Plus size={14} />{t("补货")}</button>}
      <button type="button" className={smallButton} disabled={busy || entered === null} onClick={() => void send({ set: entered })}>{left === undefined ? t("开始限量") : t("按盘点改为")}</button>
      {left !== undefined && <button type="button" className={smallButton} disabled={busy} onClick={() => void send({ set: null })}>{t("改为不限量")}</button>}
    </div>
    {error && <p role="alert" className="text-xs text-coral">{error}</p>}
    <p className="text-xs text-ink/45">{t("库存改动立即生效，不用点保存。")}</p>
  </div>;
}

export function ShopProductsEditor({ products, onChange, saved, onStockChanged }: Props) {
  const { t } = useI18n();
  const [stock, setStock] = useState(saved?.stock ?? {});
  const definitions = useResource<{ assetDefinitions: Asset[] }>("asset-definitions");
  const assets = definitions.data?.assetDefinitions ?? [];
  const add = () => onChange([...products, { id: crypto.randomUUID(), name: "", costs: [{ assetType: "", assetCode: "", quantity: 1 }], delivery: { kind: "physical", instructions: "" } }]);
  return <div className="grid gap-5">
    <header className="flex items-start justify-between gap-4">
      <div><h3 className="text-base font-semibold tracking-tight">{t("商品目录")}<span className="ml-2 text-xs font-normal tabular-nums text-ink/40">{products.length}</span></h3><p className="mt-1.5 text-xs leading-relaxed text-ink/55">{t("玩家用背包资产兑换。实体商品自取，虚拟商品自动到账。")}</p></div>
      <button type="button" className={`${button} !min-h-9 shrink-0 !px-3 !text-xs`} onClick={add}><Plus size={15} />{t("添加商品")}</button>
    </header>
    {!definitions.data ? <p className="py-8 text-center text-sm text-ink/50">{t("正在加载资产…")}</p> : <>
      {assets.length === 0 && <p className="rounded-xl bg-ink/[0.03] p-3 text-sm text-ink/60">{t("请先在「资产」中创建可用于兑换的资产。")}</p>}
      {products.length === 0 && <div className="grid justify-items-center gap-3 rounded-2xl border border-dashed border-ink/15 px-6 py-10 text-center"><Store size={28} className="text-ink/30" /><h4 className="font-medium">{t("上架第一件商品")}</h4><p className="text-xs text-ink/50">{t("设置兑换所需资产，玩家扫码即可选购。")}</p><button type="button" className={smallButton} onClick={add}><Plus size={14} />{t("添加商品")}</button></div>}
      {products.map((product, index) => {
        const update = (next: ShopProduct) => onChange(products.map((p, i) => i === index ? next : p));
        const physical = product.delivery.kind === "physical";
        const Icon = physical ? Package : Gift;
        return <section key={product.id} className="overflow-hidden rounded-2xl border border-ink/10 bg-panel">
          <header className="flex items-center gap-3 border-b border-ink/[0.06] bg-ink/[0.02] px-4 py-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-panel text-ink/60"><Icon size={18} /></span>
            <div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold">{product.name || t("未命名商品")}</p><p className="mt-0.5 text-[11px] text-ink/45">{physical ? t("实体商品 · 玩家自取") : t("虚拟商品 · 自动发放")}</p></div>
            <button type="button" className="grid size-8 place-items-center rounded-lg text-ink/35 hover:bg-coral/10 hover:text-coral" aria-label={t("删除商品")} onClick={() => onChange(products.filter((_, i) => i !== index))}><Trash2 size={15} /></button>
          </header>
          <div className="grid gap-5 p-4">
            <Field label={t("商品名称")}><input className={input} required maxLength={120} placeholder={t("例如：冰镇矿泉水")} value={product.name} onChange={e => update({ ...product, name: e.target.value })} /></Field>
            <div className="grid gap-5">
              <div className="grid gap-3"><h4 className="flex items-center gap-2 text-xs font-semibold text-ink/65"><span className="grid size-5 place-items-center rounded-full bg-ink/[0.05] text-[10px]">1</span>{t("玩家支付")}</h4><AssetRows label={t("消耗资产")} items={product.costs} assets={assets} onChange={costs => update({ ...product, costs })} /></div>
              <div className="grid gap-3 border-t border-ink/[0.06] pt-4"><h4 className="flex items-center gap-2 text-xs font-semibold text-ink/65"><span className="grid size-5 place-items-center rounded-full bg-ink/[0.05] text-[10px]">2</span>{t("玩家获得")}<ArrowRight size={13} className="text-ink/30" /></h4>
                <div className="grid grid-cols-2 gap-1 rounded-xl bg-ink/[0.04] p-1">{(["physical", "virtual"] as const).map(kind => <button type="button" key={kind} aria-pressed={product.delivery.kind === kind} className={`flex items-center justify-center gap-2 rounded-lg px-2 py-2 text-xs transition ${product.delivery.kind === kind ? "bg-panel font-semibold text-ink shadow-sm" : "text-ink/50 hover:text-ink"}`} onClick={() => { if (product.delivery.kind !== kind) update({ ...product, delivery: kind === "physical" ? { kind, instructions: "" } : { kind, assets: [{ assetType: "", assetCode: "", quantity: 1 }] } }); }}>{kind === "physical" ? <Package size={14} /> : <Gift size={14} />}{kind === "physical" ? t("实体商品") : t("虚拟商品")}</button>)}</div>
                {product.delivery.kind === "physical" ? <Field label={t("取货说明")}><input className={input} maxLength={500} placeholder={t("例如：从右侧冰箱取走一瓶")} value={product.delivery.instructions} onChange={e => update({ ...product, delivery: { kind: "physical", instructions: e.target.value } })} /><p className="mt-2 text-xs text-ink/45">{t("兑换成功后提示玩家自行取货，无需店员核销。")}</p></Field> : <AssetRows label={t("发放资产")} items={product.delivery.assets} assets={assets} onChange={items => update({ ...product, delivery: { kind: "virtual", assets: items } })} />}
              </div>
            </div>
            <div className="grid gap-3 border-t border-ink/[0.06] pt-4"><h4 className="flex items-center gap-2 text-xs font-semibold text-ink/65"><span className="grid size-5 place-items-center rounded-full bg-ink/[0.05] text-[10px]">3</span>{t("库存")}</h4>
              {saved?.products.some(item => item.id === product.id)
                ? <StockControl resourceId={saved.id} productId={product.id} left={stock[product.id]} onChange={next => { setStock(next); onStockChanged?.(); }} />
                : <p className="text-xs text-ink/45">{t("保存商品后可以设置库存，不设置则不限量。")}</p>}
            </div>
          </div>
        </section>;
      })}
    </>}
  </div>;
}
