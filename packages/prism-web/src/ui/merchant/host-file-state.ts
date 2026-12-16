export type HostFilePaneId = "left" | "right";

export type RememberedHostFilePanes = {
  leftPath: string;
  rightPath: string;
  activePane: HostFilePaneId;
};

const STORAGE_PREFIX = "prism:host-files:";
const memoryCache = new Map<string, RememberedHostFilePanes>();

/**
 * Generates a non-colliding default target name when copying a file or folder
 * into the same directory (e.g. `cfg.ini` -> `cfg_copy.ini`, `pack` -> `pack_copy`).
 */
export function suggestCopyName(name: string, isDir: boolean): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  if (isDir) return `${trimmed}_copy`;
  const lastDot = trimmed.lastIndexOf(".");
  if (lastDot <= 0) return `${trimmed}_copy`;
  return `${trimmed.slice(0, lastDot)}_copy${trimmed.slice(lastDot)}`;
}

/** Validates a single filename or folder name without path separators or traversal. */
export function isValidEntryName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  if (/[\\/]/.test(trimmed)) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) < 0x20) return false;
  }
  return true;
}

/** Reads remembered left/right folder paths for a Launcher resource. */
export function readRememberedHostFilePanes(deviceId: string): RememberedHostFilePanes | null {
  if (!deviceId) return null;
  const cached = memoryCache.get(deviceId);
  if (cached) return cached;
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(`${STORAGE_PREFIX}${deviceId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { leftPath?: unknown }).leftPath === "string" &&
      typeof (parsed as { rightPath?: unknown }).rightPath === "string"
    ) {
      const activeRaw = (parsed as { activePane?: unknown }).activePane;
      const state: RememberedHostFilePanes = {
        leftPath: (parsed as { leftPath: string }).leftPath,
        rightPath: (parsed as { rightPath: string }).rightPath,
        activePane: activeRaw === "right" ? "right" : "left",
      };
      memoryCache.set(deviceId, state);
      return state;
    }
  } catch {
    // Ignore sessionStorage errors.
  }
  return null;
}

/** Saves left/right folder paths for a Launcher resource across tab/modal switches. */
export function saveRememberedHostFilePanes(
  deviceId: string,
  state: RememberedHostFilePanes,
): void {
  if (!deviceId) return;
  memoryCache.set(deviceId, state);
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(`${STORAGE_PREFIX}${deviceId}`, JSON.stringify(state));
  } catch {
    // Ignore storage quota or security errors.
  }
}

export function clearRememberedHostFilePanes(deviceId?: string): void {
  if (deviceId) {
    memoryCache.delete(deviceId);
    if (typeof window !== "undefined") {
      try {
        window.sessionStorage.removeItem(`${STORAGE_PREFIX}${deviceId}`);
      } catch {
        // Ignore storage errors.
      }
    }
    return;
  }
  memoryCache.clear();
}
