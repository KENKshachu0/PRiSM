import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ArrowRight, Check, ChevronLeft, ChevronsUpDown, Coins, DoorOpen, Gamepad2, Info, Loader2, Lock, Minus, Plus, Power, RefreshCw, Trash2, X } from "lucide-react";
import { allPageBlocks, buildButtonPayload, canSubmitButton, tallyOf, walkPageBlocks, type PageButton, type PageButtonConfirm, type PageButtonIcon } from "@prism/page-protocol";
import { billTime } from "../bill-time";
import { PlayerDialog } from "../PlayerAccount";
import { InlineNoticeLine, NoticeIcon } from "./notices";
import { usePageContext } from "./page-context";

export const BUTTON_ICONS: Record<PageButtonIcon, typeof Coins> = {
  coin: Coins,
  power: Power,
  door: DoorOpen,
  plus: Plus,
  refresh: RefreshCw,
  game: Gamepad2,
  check: Check,
  lock: Lock,
  info: Info,
  warning: AlertTriangle,
  close: X,
  "arrow-right": ArrowRight,
  minus: Minus,
  trash: Trash2,
  back: ChevronLeft,
};

export function ButtonBlock({ block }: { block: PageButton }) {
  const { page, form, actions, addingCard, noticeAboveButton, closeSheet, openTarget } = usePageContext();
  // Asked here, so a button that leaves the page takes its question with it.
  const [confirming, setConfirming] = useState<{ ask: PageButtonConfirm; picked?: string } | null>(null);
  const [choosing, setChoosing] = useState(false);
  const pressRef = useRef<() => void>(() => {});
  const handled = useRef(actions.pressRequest?.n ?? 0);
  useEffect(() => {
    const request = actions.pressRequest;
    if (!request || request.id !== block.id || request.n === handled.current) return;
    handled.current = request.n;
    pressRef.current();
  }, [actions.pressRequest, block.id]);
  if (addingCard && block.hideDuringCapture) return null;

  const Icon = block.icon ? BUTTON_ICONS[block.icon] : null;
  const pressing = actions.busy?.id === block.id || actions.waitingId === block.id;
  const anchored = actions.noteFor(block.id);
  const note = anchored?.presentation === "field" && anchored.fieldId ? null : anchored;
  const onButton = block.answerOnButton && (!note?.presentation || note.presentation === "control") ? note : null;
  const { code } = actions;
  const label = block.enabled && onButton ? onButton.body : code && block.againLabel ? block.againLabel : block.label;
  const iconOnly = block.size === "icon" && !!Icon;
  const style = `${block.style ? ` ${block.style}` : ""}${block.size ? ` is-${block.size}` : ""}`;
  const blocks = allPageBlocks(page);
  const ready = canSubmitButton(block, blocks, form.values);
  const capsule = block.style === "capsule";
  const iconSize = capsule || block.size ? 18 : 22;
  const submit = (picked?: string) => {
    // The one action the client runs itself.
    if (block.action === "sheet.close") return closeSheet?.();
    if (block.set) return form.setValue(block.set.field, block.set.value);
    if (block.open) {
      const values = block.collect ? buildButtonPayload(block, blocks, form.values) as Record<string, number> : undefined;
      return openTarget?.({ ...block.open, ...(values ? { values } : {}) });
    }
    void actions.run(block.id, block.action, buildButtonPayload(block, blocks, form.values, picked), block.needsLocation, block.wait);
  };
  /** `{total}` is what the tally the question names adds up to as it stands. */
  const confirmBody = (ask: PageButtonConfirm) => {
    const tally = walkPageBlocks(blocks).find((one) => one.kind === "tally" && one.id === ask.tally);
    return tally?.kind === "tally" ? ask.body.replace("{total}", tallyOf(tally, { blocks }, form.values).title) : ask.body;
  };
  const pick = (value: string, ask?: PageButtonConfirm) => {
    setChoosing(false);
    if (value === block.menu?.selected) return;
    if (ask) setConfirming({ ask, picked: value });
    else submit(value);
  };
  const pressButton = () => {
    if (block.menu) setChoosing(true);
    else if (block.confirm) setConfirming({ ask: block.confirm });
    else submit();
  };
  pressRef.current = pressButton;

  return (
    <div className="grid gap-3">
      {code && block.againLabel && (
        <div className="door-password">
          <h2>{code.title}</h2>
          <output className="select-all">{code.value}</output>
          <small>{code.expiresLabel} {billTime(code.expiresAt).time}</small>
          <p>{code.hint}</p>
        </div>
      )}
      {!onButton && noticeAboveButton && note && <InlineNoticeLine note={note} />}
      <button
        className={capsule ? "page-capsule" : `session-action${style}`}
        data-level={onButton?.level}
        data-off={!ready || undefined}
        aria-label={iconOnly ? label : undefined}
        disabled={actions.blocked || pressing || !ready || !!onButton}
        aria-live={block.answerOnButton ? "polite" : undefined}
        aria-haspopup={block.menu ? "dialog" : undefined}
        onClick={pressButton}
      >
        {pressing ? <Loader2 size={iconSize} className="animate-spin" />
          : onButton ? <NoticeIcon level={onButton.level} size={iconSize} />
          : Icon ? <Icon size={iconSize} aria-hidden="true" /> : null}
        {capsule ? <>{" "}<span>{label}</span></> : iconOnly ? null : <>{" "}{label}</>}
        {block.menu && <ChevronsUpDown size={16} className="page-menu-chevron" aria-hidden="true" />}
      </button>
      {!onButton && !noticeAboveButton && note && <InlineNoticeLine note={note} />}
      {/* Outside the page's grid, whose heading styles would reach into the dialog. */}
      {choosing && block.menu && createPortal(
        <PlayerDialog title={block.menu.title} onClose={() => setChoosing(false)}>
          <div className="page-select-list page-menu-list">
            {block.menu.options.map((option) => (
              <button
                key={option.value}
                type="button"
                className="page-select-option"
                aria-current={option.value === block.menu!.selected || undefined}
                disabled={actions.blocked || !ready || option.disabled}
                onClick={() => pick(option.value, option.confirm ?? block.confirm)}
              >
                <span className="page-select-option-copy">
                  <strong>{option.label}</strong>
                  {option.detail && <small>{option.detail}</small>}
                </span>
                {option.value === block.menu!.selected && <Check size={20} className="text-mint shrink-0" aria-hidden="true" />}
              </button>
            ))}
          </div>
        </PlayerDialog>,
        document.body,
      )}
      {confirming && createPortal(
        <PlayerDialog title={confirming.ask.title} dismissDisabled={!!actions.busy} onClose={() => setConfirming(null)}>
          <div className="page-confirm">
            <p>{confirmBody(confirming.ask)}</p>
            <div className="page-confirm-actions">
              <button type="button" className="session-action" disabled={!!actions.busy} onClick={() => setConfirming(null)}>
                {confirming.ask.cancelLabel}
              </button>
              <button
                type="button"
                className={`session-action ${confirming.ask.destructive ? "destructive solid" : "primary"}`}
                disabled={actions.blocked || !ready}
                onClick={() => { setConfirming(null); submit(confirming.picked); }}
              >
                {confirming.ask.confirmLabel}
              </button>
            </div>
          </div>
        </PlayerDialog>,
        document.body,
      )}
    </div>
  );
}
