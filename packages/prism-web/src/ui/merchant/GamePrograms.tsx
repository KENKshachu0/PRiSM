import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Check, ChevronDown, FolderOpen, Plus, Trash2, X } from "lucide-react";
import type { GameAccess, GameControls, HostProgram } from "../../api";
import { useI18n } from "../../i18n";
import type { IdentityGroup } from "./IdentityGroups";
import { Field, button, buttonQuiet, input, useMerchant, useResource } from "./shared";

const CONTROLS: Array<[GameControls, string]> = [["cabinet", "刷卡投币"], ["text", "文字输入"]];
const ACCESS: Array<[GameAccess["mode"], string]> = [["none", "不开放"], ["everyone", "所有玩家"], ["groups", "指定身份组"]];

/**
 * The launcher's program list. Each reads as one line until opened: a shop has
 * many games and changes one at a time.
 */
export function GamePrograms({ programs, onChange, onRemoved }: {
  programs: HostProgram[];
  onChange: (next: HostProgram[]) => void;
  /** The default program refers to one by its identifier. */
  onRemoved: (name: string) => void;
}) {
  const { t } = useI18n();
  const groups = useResource<{ identityGroups: IdentityGroup[] }>("identity-groups").data?.identityGroups;
  const [open, setOpen] = useState<number | null>(null);

  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">{t("可切换的游戏")}</span>
        <button
          type="button"
          className={`${button} !min-h-9 !rounded-xl !px-3.5 !py-1.5 !text-xs border-dashed`}
          onClick={() => { onChange([...programs, { name: newProgramName(), title: "", path: "" }]); setOpen(programs.length); }}
        >
          <Plus size={14} aria-hidden="true" />
          {t("添加游戏")}
        </button>
      </div>
      {programs.length > 0 && (
        <ul className="divide-y divide-ink/10 overflow-hidden rounded-xl border border-ink/10 bg-panel">
          {programs.map((program, index) => (
            <li key={index}>
              <Summary program={program} groups={groups} open={open === index} toggle={() => setOpen(open === index ? null : index)} />
              {open === index && (
                <Editor
                  program={program}
                  groups={groups}
                  onChange={(next) => onChange(programs.map((one, at) => (at === index ? next : one)))}
                  onRemove={() => {
                    onRemoved(program.name);
                    onChange(programs.filter((_, at) => at !== index));
                    setOpen(null);
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The identifier of a new game. It only has to be unlike the others. */
const newProgramName = () => `g-${crypto.randomUUID().slice(0, 8)}`;

/** An older entry that never had a game name goes by its identifier. */
export const gameName = (program: HostProgram) => program.title ?? program.name;

function Summary({ program, groups, open, toggle }: {
  program: HostProgram; groups: IdentityGroup[] | undefined; open: boolean; toggle: () => void;
}) {
  const { t } = useI18n();
  const access = program.access ?? { mode: "none" };
  const unfinished = !gameName(program).trim() || !program.path.trim() || (access.mode === "groups" && !access.groupIds.length);
  const who = access.mode === "everyone" ? t("所有玩家")
    : access.mode === "groups" ? groups?.filter((group) => access.groupIds.includes(group.id)).map((group) => group.name).join("、")
    : t("不开放");
  return (
    <button type="button" className="focus-ring flex w-full items-center gap-3 px-3.5 py-3 text-left hover:bg-ink/[0.025]" aria-expanded={open} onClick={toggle}>
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="truncate text-sm font-medium">{gameName(program).trim() || t("新游戏")}</span>
        {program.path && <span className="truncate font-mono text-[11px] text-ink/45" title={program.path}>{program.path}</span>}
      </span>
      <span
        className={`max-w-[45%] shrink-0 truncate rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
          unfinished ? "bg-coral/10 text-coral" : access.mode === "none" ? "bg-ink/[0.05] text-ink/55" : "bg-mint/10 text-mint"
        }`}
      >
        {unfinished ? t("待填写") : who}
      </span>
      <ChevronDown size={16} className={`shrink-0 text-ink/40 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden="true" />
    </button>
  );
}

function Editor({ program, groups, onChange, onRemove }: {
  program: HostProgram; groups: IdentityGroup[] | undefined; onChange: (next: HostProgram) => void; onRemove: () => void;
}) {
  const { t } = useI18n();
  const { shopCode } = useMerchant();
  const controls = program.controls ?? "cabinet";
  const access: GameAccess = program.access ?? { mode: "none" };
  const chosen = access.mode === "groups" ? access.groupIds : [];

  return (
    <div className="grid gap-4 border-t border-ink/10 bg-ink/[0.02] px-3.5 py-4">
      <Field label="游戏名称">
        <input className={input} placeholder={t("舞萌 DX")} maxLength={40} value={gameName(program)}
          onChange={(event) => onChange({ ...program, title: event.target.value })} />
      </Field>
      <Field label="启动路径">
        <input className={`${input} !font-mono !text-xs`} placeholder="D:\Games\maimai\start.bat" maxLength={512} value={program.path}
          onChange={(event) => onChange({ ...program, path: event.target.value })} />
      </Field>

      <div className="grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-sm font-medium">
            <FolderOpen size={14} className="text-ink/50" aria-hidden="true" />
            {t("游戏数据包目录")}
          </span>
          <button
            type="button"
            className={`${buttonQuiet} !min-h-8 !rounded-lg !px-2.5 !text-xs`}
            disabled={(program.dataDirs?.length ?? 0) >= 16}
            onClick={() => onChange({ ...program, dataDirs: [...(program.dataDirs ?? []), ""] })}
          >
            <Plus size={13} aria-hidden="true" />
            {t("添加数据包目录")}
          </button>
        </div>
        {(program.dataDirs ?? []).length > 0 && (
          <div className="grid gap-1.5">
            {(program.dataDirs ?? []).map((dir, dirIndex) => (
              <div key={dirIndex} className="flex items-center gap-1.5">
                <input
                  className={`${input} min-w-0 flex-1 !font-mono !text-xs`}
                  placeholder="D:\Games\maimai\option"
                  maxLength={512}
                  value={dir}
                  onChange={(event) => {
                    const next = [...(program.dataDirs ?? [])];
                    next[dirIndex] = event.target.value;
                    onChange({ ...program, dataDirs: next });
                  }}
                />
                <button
                  type="button"
                  aria-label={t("移除目录")}
                  className="focus-ring grid size-9 shrink-0 place-items-center rounded-lg text-ink/45 hover:bg-coral/10 hover:text-coral"
                  onClick={() => {
                    const next = (program.dataDirs ?? []).filter((_, at) => at !== dirIndex);
                    onChange({ ...program, dataDirs: next.length ? next : undefined });
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}
        <p className="text-[11px] leading-relaxed text-ink/50">
          {t("用于智能解包自动识别放置，目录内可存放多个包含 DataConfig.xml 或 data.conf 的文件夹。")}
        </p>
      </div>

      <Choice label="玩家可启动">
        <Segments options={ACCESS} value={access.mode}
          onChange={(mode) => onChange({ ...program, access: mode === "groups" ? { mode, groupIds: chosen } : { mode } })} />
        {access.mode === "groups" && (
          <div className="flex flex-wrap items-center gap-1.5">
            {groups?.map((group) => (
              <Chip key={group.id} on={chosen.includes(group.id)}
                toggle={(on) => onChange({
                  ...program,
                  access: { mode: "groups", groupIds: on ? [...chosen, group.id] : chosen.filter((id) => id !== group.id) },
                })}>
                {group.name}
              </Chip>
            ))}
            {groups && !groups.length && (
              <Link className="text-xs text-mint underline" to={`/merchant/${shopCode}/assets?tab=identities`}>{t("还没有身份组，先去新建")}</Link>
            )}
          </div>
        )}
      </Choice>

      <Choice label="运行时玩家页面">
        <Segments options={CONTROLS} value={controls} onChange={(next) => onChange({ ...program, controls: next })} />
      </Choice>

      <button type="button" className={`${buttonQuiet} -ml-2 min-h-9 justify-self-start px-2 text-xs !text-coral`} onClick={onRemove}>
        <Trash2 size={14} aria-hidden="true" />
        {t("删除游戏")}
      </button>
    </div>
  );
}

function Choice({ label, children }: { label: string; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <div role="group" aria-label={t(label)} className="grid gap-2">
      <span className="text-sm font-medium">{t(label)}</span>
      {children}
    </div>
  );
}

/** One choice of a few, all in sight. */
function Segments<Value extends string>({ options, value, onChange }: {
  options: Array<[Value, string]>; value: Value; onChange: (next: Value) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="inline-flex flex-wrap gap-1 justify-self-start rounded-xl border border-ink/10 bg-ink/[0.03] p-1">
      {options.map(([one, label]) => (
        <button key={one} type="button" aria-pressed={value === one}
          className={`focus-ring rounded-lg px-3.5 py-1.5 text-xs transition-colors ${
            value === one ? "bg-panel font-medium text-ink shadow-sm" : "text-ink/60 hover:text-ink"
          }`}
          onClick={() => onChange(one)}>
          {t(label)}
        </button>
      ))}
    </div>
  );
}

function Chip({ on, toggle, children }: { on: boolean; toggle: (on: boolean) => void; children: ReactNode }) {
  return (
    <button type="button" aria-pressed={on} onClick={() => toggle(!on)}
      className={`focus-ring inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3.5 text-xs transition-colors ${
        on ? "border-mint bg-mint/[0.10] font-semibold text-ink" : "border-ink/15 bg-panel text-ink/60 hover:text-ink"
      }`}>
      {on && <Check size={13} className="text-mint" aria-hidden="true" />}
      {children}
    </button>
  );
}
