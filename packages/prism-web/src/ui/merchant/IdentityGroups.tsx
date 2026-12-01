import { useState } from "react";
import { useI18n } from "../../i18n";
import { assetTypeName } from "./AssetDetails";
import {
  ActionForm, Field, Modal, State, Table, button, cell, input, primary, segment, useMerchant, useResource, useStaffApi,
  type Asset,
} from "./shared";

export type IdentityGroup = { id: string; name: string; assets: Array<{ type: string; code: string }> };

const rowButton = `${button} !min-h-9 !rounded-xl !px-3.5 !py-1.5 !text-sm`;
const keyOf = (asset: { type: string; code: string }) => `${asset.type}\u0000${asset.code}`;

/**
 * Named sets of players, decided by what they hold. `creating` is owned by the
 * page, whose one create button serves every tab.
 */
export function IdentityGroupsTab({ assets, creating, onCreate, onCloseCreate }: {
  assets: Asset[]; creating: boolean; onCreate: () => void; onCloseCreate: () => void;
}) {
  const { t } = useI18n();
  const { can } = useMerchant();
  const canWrite = can("assets.manage");
  const request = useStaffApi();
  const groups = useResource<{ identityGroups: IdentityGroup[] }>("identity-groups");
  const [editing, setEditing] = useState<IdentityGroup | null>(null);
  const [removing, setRemoving] = useState<IdentityGroup | null>(null);
  const target = editing ?? (creating ? { id: "", name: "", assets: [] } : null);
  const close = () => { setEditing(null); onCloseCreate(); };
  const nameOf = (asset: { type: string; code: string }) =>
    assets.find((one) => keyOf(one) === keyOf(asset))?.name ?? asset.code;

  if (!groups.data) return <State error={groups.error} />;
  return (
    <div className="grid gap-4">
      <p className="text-sm leading-relaxed text-ink/60">
        {t("持有组内任意一个资产的玩家就属于这个身份组，过期、归档或用完的资产不算。游戏等功能可以只对指定身份组开放。")}
      </p>
      {!groups.data.identityGroups.length ? (
        <div className="rounded-xl border border-dashed border-ink/20 px-6 py-14 text-center">
          <p className="font-medium">{t("还没有身份组")}</p>
          <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-ink/55">{t("比如把月卡、季卡、年卡归为「会员」。")}</p>
          {canWrite && <button type="button" className={`${primary} mt-5`} onClick={onCreate}>{t("新建身份组")}</button>}
        </div>
      ) : (
        <Table headers={["名称", "包含的资产（持有任意一个）", "操作"]}>
          {groups.data.identityGroups.map((group) => (
            <tr key={group.id}>
              <td className={`${cell} font-medium`}>{group.name}</td>
              <td className={cell}>{group.assets.map(nameOf).join("、")}</td>
              <td className={`${cell} whitespace-nowrap`}>
                {canWrite && (
                  <div className="flex gap-2">
                    <button type="button" className={rowButton} onClick={() => setEditing(group)}>{t("编辑")}</button>
                    <button type="button" className={rowButton} onClick={() => setRemoving(group)}>{t("删除")}</button>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
      {target && (
        <Modal title={target.id ? "编辑身份组" : "新建身份组"} close={close} wide>
          <ActionForm
            done={() => { close(); groups.reload(); }}
            submit={(form) => {
              const chosen = new Set(form.getAll("asset"));
              // A chosen asset that is archived since stays in the group until unticked.
              const picked = assets.filter((asset) => chosen.has(keyOf(asset))).map(({ type, code }) => ({ type, code }));
              if (!picked.length) throw new Error(t("请至少选择一个资产"));
              return request(`identity-groups/${segment(target.id || crypto.randomUUID())}`, "PUT", { name: form.get("name"), assets: picked });
            }}
          >
            <Field label="名称">
              <input className={input} name="name" required maxLength={40} defaultValue={target.name} />
            </Field>
            <fieldset className="grid gap-2">
              <legend className="mb-1 text-sm font-medium">{t("包含的资产（持有任意一个）")}</legend>
              {assets
                .filter((asset) => asset.status !== "archived" || target.assets.some((one) => keyOf(one) === keyOf(asset)))
                .map((asset) => (
                  <label key={keyOf(asset)} className="flex cursor-pointer items-center gap-3 rounded-lg border border-ink/15 p-3 text-sm">
                    <input type="checkbox" name="asset" value={keyOf(asset)} defaultChecked={target.assets.some((one) => keyOf(one) === keyOf(asset))} />
                    <span className="min-w-0 flex-1 truncate font-medium">{asset.name}</span>
                    <span className="shrink-0 text-xs text-ink/55">
                      {assetTypeName(asset.type, t)}{asset.status === "archived" ? ` · ${t("已归档")}` : ""}
                    </span>
                  </label>
                ))}
            </fieldset>
          </ActionForm>
        </Modal>
      )}
      {removing && (
        <Modal title="删除身份组" close={() => setRemoving(null)}>
          <ActionForm label="删除" done={() => { setRemoving(null); groups.reload(); }}
            submit={() => request(`identity-groups/${segment(removing.id)}`, "DELETE")}>
            <p className="text-sm leading-relaxed">{t("删除「{name}」？玩家持有的资产不受影响。", { name: removing.name })}</p>
          </ActionForm>
        </Modal>
      )}
    </div>
  );
}
