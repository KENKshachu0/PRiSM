import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import type { PageButton } from "@prism/page-protocol";
import { BUTTON_ICONS } from "./ButtonBlock";
import { usePageContext } from "./page-context";
import { SWIPE_OPEN, swipeOffset, swipeSettle } from "./swipe";

/** Sent by the row being swiped, so that only one stays open. */
const SWIPING = "prism-row-swiping";

type Gesture = {
  pointer: number; x: number; y: number;
  /** Where the row already was when the finger came down. */
  from: number;
  /** Undecided until the finger has moved enough to tell a swipe from a scroll. */
  swiping: boolean; at: number; lastX: number; velocity: number;
};

/** A row with an action behind it, uncovered by dragging the row towards its start. */
export function SwipeRow({ action, children }: { action: PageButton; children: ReactNode }) {
  const { actions, form } = usePageContext();
  const root = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const swallowClick = useRef(false);
  const [travel, setTravel] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [running, setRunning] = useState(false);
  const width = root.current?.offsetWidth ?? 320;
  const { shown, armed } = running ? { shown: width, armed: true } : swipeOffset(travel, width);
  const usable = action.enabled && !actions.blocked && !running;
  const Icon = action.icon ? BUTTON_ICONS[action.icon] : null;

  async function run() {
    // Something else under way: leave the button showing, to be pressed again.
    if (!usable) return setTravel(SWIPE_OPEN);
    // Setting a quantity is done here, at once.
    if (action.set) {
      form.setValue(action.set.field, action.set.value);
      return setTravel(0);
    }
    setRunning(true);
    await actions.run(action.id, action.action, action.payload, action.needsLocation);
    // The row is gone if the action took it away; otherwise it comes back.
    setRunning(false);
    setTravel(0);
  }

  // Touching anything else, or swiping another row, puts this one back.
  const open = travel > 0;
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => { if (!root.current?.contains(event.target as Node)) setTravel(0); };
    const another = (event: Event) => { if ((event as CustomEvent).detail !== root.current) setTravel(0); };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener(SWIPING, another);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener(SWIPING, another);
    };
  }, [open]);

  function down(event: PointerEvent<HTMLDivElement>) {
    swallowClick.current = false;
    if (running || event.button !== 0) return;
    gesture.current = {
      pointer: event.pointerId, x: event.clientX, y: event.clientY, from: Math.max(travel, 0),
      swiping: false, at: event.timeStamp, lastX: event.clientX, velocity: 0,
    };
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (!current || current.pointer !== event.pointerId) return;
    const dx = current.x - event.clientX;
    if (!current.swiping) {
      const dy = current.y - event.clientY;
      if (Math.hypot(dx, dy) < 8) return;
      // Mostly vertical, or pushing a closed row the way it cannot go: the page's to scroll.
      if (Math.abs(dy) >= Math.abs(dx) || (dx < 0 && !current.from)) { gesture.current = null; return; }
      current.swiping = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      window.dispatchEvent(new CustomEvent(SWIPING, { detail: root.current }));
      setDragging(true);
    }
    const elapsed = event.timeStamp - current.at;
    if (elapsed > 0) current.velocity = (current.lastX - event.clientX) / elapsed;
    current.at = event.timeStamp;
    current.lastX = event.clientX;
    setTravel(current.from + dx);
  }
  function up(event: PointerEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (!current || current.pointer !== event.pointerId) return;
    gesture.current = null;
    setDragging(false);
    if (!current.swiping) {
      // A tap on an open row only closes it.
      if (current.from) { swallowClick.current = true; setTravel(0); }
      return;
    }
    swallowClick.current = true;
    const cancelled = event.type === "pointercancel";
    // A finger that stopped before lifting did not flick.
    const velocity = event.timeStamp - current.at > 80 ? 0 : current.velocity;
    const outcome = cancelled ? "closed" : swipeSettle(current.from + current.x - event.clientX, velocity, width);
    if (outcome === "run") void run();
    else setTravel(outcome === "open" ? SWIPE_OPEN : 0);
  }

  return (
    <div ref={root} className="page-swipe" data-dragging={dragging || undefined} data-armed={armed || undefined}>
      <div
        className="page-swipe-content"
        style={shown ? { transform: `translateX(${-shown}px)` } : undefined}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        // A drag that started on a button is not a press of it.
        onClickCapture={(event) => {
          if (!swallowClick.current) return;
          swallowClick.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {children}
      </div>
      {/* Reachable by keyboard and screen reader while out of sight: focusing it uncovers it. */}
      <button
        type="button"
        className="page-swipe-action"
        data-style={action.style}
        style={{ width: Math.max(0, shown - 12) }}
        disabled={!usable}
        onFocus={() => setTravel(SWIPE_OPEN)}
        onClick={() => void run()}
      >
        {running ? <Loader2 size={18} className="animate-spin" aria-hidden="true" />
          : Icon ? <Icon size={18} aria-hidden="true" /> : null}
        <span>{action.label}</span>
      </button>
    </div>
  );
}
