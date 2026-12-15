export type ResizeDirection = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

export type ModalSize = {
  width: number;
  height: number;
};

export type ResizeBounds = {
  minWidth: number;
  minHeight: number;
  maxWidth: number;
  maxHeight: number;
};

const STORAGE_PREFIX = "prism:modal-size:";

/** Clamps a requested modal size into valid viewport-relative bounds. */
export function clampModalSize(size: ModalSize, bounds: ResizeBounds): ModalSize {
  const maxWidth = Math.max(160, Math.floor(bounds.maxWidth));
  const maxHeight = Math.max(160, Math.floor(bounds.maxHeight));
  const minWidth = Math.min(Math.max(160, Math.floor(bounds.minWidth)), maxWidth);
  const minHeight = Math.min(Math.max(160, Math.floor(bounds.minHeight)), maxHeight);
  return {
    width: Math.round(Math.min(maxWidth, Math.max(minWidth, size.width))),
    height: Math.round(Math.min(maxHeight, Math.max(minHeight, size.height))),
  };
}

/**
 * Computes the next width and height for a centered (`m-auto`) `<dialog>`.
 * Expanding an edge by `delta` grows both sides around the center, so `2 * delta`
 * keeps the dragged edge/corner aligned 1:1 under the pointer.
 */
export function computeCenteredResize(
  start: ModalSize,
  dx: number,
  dy: number,
  direction: ResizeDirection,
  bounds: ResizeBounds,
): ModalSize {
  let width = start.width;
  let height = start.height;
  if (direction.includes("e")) width += dx * 2;
  if (direction.includes("w")) width -= dx * 2;
  if (direction.includes("s")) height += dy * 2;
  if (direction.includes("n")) height -= dy * 2;
  return clampModalSize({ width, height }, bounds);
}

/** Reads a previously persisted modal size from `localStorage` if valid. */
export function readStoredModalSize(key?: string): ModalSize | null {
  if (!key || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { width?: unknown }).width === "number" &&
      typeof (parsed as { height?: unknown }).height === "number" &&
      Number.isFinite((parsed as { width: number }).width) &&
      Number.isFinite((parsed as { height: number }).height) &&
      (parsed as { width: number }).width > 0 &&
      (parsed as { height: number }).height > 0
    ) {
      return {
        width: (parsed as { width: number }).width,
        height: (parsed as { height: number }).height,
      };
    }
  } catch {
    // Ignore storage access or JSON parse errors.
  }
  return null;
}

/** Persists or clears a modal size in `localStorage`. */
export function writeStoredModalSize(key: string | undefined, size: ModalSize | null): void {
  if (!key || typeof window === "undefined") return;
  try {
    const storageKey = `${STORAGE_PREFIX}${key}`;
    if (!size) {
      window.localStorage.removeItem(storageKey);
    } else {
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({ width: Math.round(size.width), height: Math.round(size.height) }),
      );
    }
  } catch {
    // Ignore storage quota or security errors.
  }
}
