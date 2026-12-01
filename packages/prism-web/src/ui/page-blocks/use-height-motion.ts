import { useLayoutEffect, useRef } from "react";

/**
 * For a box that stays on screen while what is in it changes, such as the bar under a store: it grows
 * or shrinks to its new height rather than jumping there.
 */
export function useHeightMotion<T extends HTMLElement>(active: boolean) {
  const ref = useRef<T>(null);
  const settled = useRef<number | null>(null);
  // After every draw: what is inside can change without this box's own props doing so.
  useLayoutEffect(() => {
    const node = ref.current;
    if (!active || !node?.animate) return;
    const running = node.getAnimations().find((animation) => animation.id === "height");
    // Part way through an earlier move, it carries on from where it is.
    const from = running ? node.offsetHeight : settled.current;
    running?.cancel();
    const to = node.offsetHeight;
    settled.current = to;
    if (from === null || from === to || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    node.animate(
      [{ height: `${from}px`, overflow: "hidden" }, { height: `${to}px`, overflow: "hidden" }],
      { id: "height", duration: 320, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
    );
  });
  return ref;
}
