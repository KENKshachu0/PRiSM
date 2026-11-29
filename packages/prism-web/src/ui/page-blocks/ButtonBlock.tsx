import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ArrowRight, Check, ChevronsUpDown, Coins, DoorOpen, Gamepad2, Info, Loader2, Lock, Plus, Power, RefreshCw, X } from "lucide-react";
import { allPageBlocks, buildButtonPayload, canSubmitButton, type PageButton, type PageButtonConfirm, type PageButtonIcon } from "@prism/page-protocol";
import { billTime } from "../bill-time";
import { PlayerDialog } from "../PlayerAccount";
import { InlineNoticeLine, NoticeIcon } from "./notices";
import { usePageContext } from "./page-context";

const ICONS: Record<PageButtonIcon, typeof Coins> = {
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
};

export function ButtonBlock({ block }: { block: PageButton }) {
  const { page, form, actions, addingCard, noticeAboveButton, closeSheet } = usePageContext();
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

  const Icon = block.icon ? ICONS[block.icon] : null;
  const pressing = actions.busy?.id === block.id || actions.waitingId === block.id;
  const anchored = actions.noteFor(block.id);
  const note = anchored?.presentation === "field" && anchored.fieldId ? null : anchored;
  const onButton = block.answerOnButton && (!note?.presentation || note.presentation === "control") ? note : null;
  const { code } = actions;
  const label = block.enabled && onButton ? onButton.body : code && block.againLabel ? block.againLabel : block.label;
  const style = block.style ? ` ${block.style}` : "";
  const blocks = allPageBlocks(page);
  const ready = canSubmitButton(block, blocks, form.values);
  const capsule = block.style === "capsule";
  const iconSize = capsule ? 18 : 22;
  const submit = (picked?: string) => {
    // The one action the client runs itself.
    if (block.action === "sheet.close") return closeSheet?.();
    void actions.run(block.id, block.action, buildButtonPayload(block, blocks, form.values, picked), block.needsLocation, block.wait);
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
        disabled={actions.blocked || pressing || !ready || !!onButton}
        aria-live={block.answerOnButton ? "polite" : undefined}
        aria-haspopup={block.menu ? "dialog" : undefined}
        onClick={pressButton}
      >
        {pressing ? <Loader2 size={iconSize} className="animate-spin" />
          : onButton ? <NoticeIcon level={onButton.level} size={iconSize} />
          : Icon ? <Icon size={iconSize} /> : null}{" "}
        {capsule ? <span>{label}</span> : label}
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
            <p>{confirming.ask.body}</p>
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
