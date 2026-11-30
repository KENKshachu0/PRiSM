import type {
  PageBlock, PageButton, PageConsent, PageInputField, PageSegments, PageSelectField, PageStepper, PageToggleField, PageUploadField,
} from "./blocks";
import { walkPageBlocks } from "./tree";

export type PageFieldValue = string | boolean | number | string[];

/** Everything the player changes on a page and the client keeps; the picked tab of `segments` is one of them. */
export type PageFieldBlock =
  | PageInputField | PageSelectField | PageToggleField | PageUploadField | PageConsent | PageStepper | PageSegments;

export function isFieldBlock(block: PageBlock): block is PageFieldBlock {
  return block.kind === "input" || block.kind === "select" || block.kind === "toggle" || block.kind === "upload"
    || block.kind === "consent" || block.kind === "stepper" || block.kind === "segments";
}

function defaultFieldValue(field: PageFieldBlock): PageFieldValue {
  switch (field.kind) {
    case "input":
    case "select":
      return typeof field.defaultValue === "string" ? field.defaultValue : "";
    case "upload":
      return [];
    case "toggle":
      return typeof field.defaultValue === "boolean" ? field.defaultValue : false;
    case "consent":
      return false;
    case "stepper":
      return Math.max(0, Math.min(field.max, field.value));
    case "segments":
      return field.selected;
  }
}

/** The value kept from before as this field takes it, or nothing when it no longer fits. */
function keptValue(field: PageFieldBlock, value: PageFieldValue | undefined): PageFieldValue | undefined {
  switch (field.kind) {
    case "upload":
      return Array.isArray(value) ? value : undefined;
    case "toggle":
    case "consent":
      return typeof value === "boolean" ? value : undefined;
    case "stepper":
      return typeof value === "number" ? Math.max(0, Math.min(field.max, value)) : undefined;
    case "segments":
      return field.items.some((item) => item.id === value) ? value : undefined;
    default:
      return typeof value === "string" ? value : undefined;
  }
}

/** Keeps live field edits, initializes newly visible fields from `defaultValue`, and prunes removed IDs. */
export function reconcileFieldValues(
  blocks: readonly PageBlock[],
  current: Record<string, PageFieldValue>,
): Record<string, PageFieldValue> {
  const next: Record<string, PageFieldValue> = {};
  for (const block of walkPageBlocks(blocks)) {
    if (!isFieldBlock(block)) continue;
    next[block.id] = keptValue(block, current[block.id]) ?? defaultFieldValue(block);
  }
  return next;
}

function blockIndex(blocks: readonly PageBlock[]): Map<string, PageBlock> {
  const byId = new Map<string, PageBlock>();
  for (const block of walkPageBlocks(blocks)) {
    if (!byId.has(block.id)) byId.set(block.id, block);
  }
  return byId;
}

export function canSubmitButton(
  button: PageButton,
  blocks: readonly PageBlock[],
  values: Record<string, PageFieldValue>,
): boolean {
  if (!button.enabled) return false;
  if (button.requires && values[button.requires] !== true) return false;
  if (!button.collect?.length) return true;
  const byId = blockIndex(blocks);
  for (const id of button.collect) {
    const field = byId.get(id);
    if (!field || !isFieldBlock(field)) continue;
    const value = values[field.id] ?? defaultFieldValue(field);
    switch (field.kind) {
      case "consent":
        if (value !== true) return false;
        break;
      case "toggle":
        if (field.required && value !== true) return false;
        break;
      case "input":
        if (field.required && (typeof value !== "string" || value.trim().length === 0)) return false;
        break;
      case "upload":
        if (field.required && (!Array.isArray(value) || !value.length)) return false;
        break;
      case "select":
        if (field.required) {
          if (typeof value !== "string") return false;
          const option = field.options.find((entry) => entry.value === value);
          if (!option || option.disabled) return false;
        }
        break;
    }
  }
  return true;
}

/** Builds action payload: collected form values first, then static `button.payload`, then `consent: true` when `requires` is set. */
export function buildButtonPayload(
  button: PageButton,
  blocks: readonly PageBlock[],
  values: Record<string, PageFieldValue>,
  /** The value picked from `button.menu`. */
  picked?: string,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  let hasAny = false;
  if (button.menu && picked !== undefined) {
    out[button.menu.field] = picked;
    hasAny = true;
  }
  if (button.collect?.length) {
    const byId = blockIndex(blocks);
    for (const id of button.collect) {
      const field = byId.get(id);
      if (!field || !isFieldBlock(field)) continue;
      const key = field.kind === "consent" || field.kind === "segments" ? field.id : (field.name || field.id);
      out[key] = values[field.id] ?? defaultFieldValue(field);
      hasAny = true;
    }
  }
  if (button.payload) {
    Object.assign(out, button.payload);
    hasAny = true;
  }
  if (button.requires) {
    out.consent = true;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}
