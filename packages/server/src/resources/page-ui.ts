import type {
  PageQr, PageBanner, PageBill, PageBlock, PageButton, PageConsent, PageCopy, PageDivider, PageImage, PageInputField, PageKeyValue,
  PageKeyValueItem, PageLinks, PageList, PageListItem, PageRow, PageSection, PageSegments, PageSelectField, PageSelectOption,
  PageStatusIcon, PageStepper, PageTally, PageText, PageToggleField, PageUploadField,
} from "@prism/page-protocol";

/** Builds page blocks, leaving out what was not given. The platform's own pages are made with these too. */
function compact<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}

export const pageUi = {
  section(
    id: string,
    blocks: PageBlock[],
    opts: Omit<PageSection, "kind" | "id" | "blocks"> = {},
  ): PageSection {
    return compact({ kind: "section", id, ...opts, blocks });
  },

  row(id: string, blocks: PageBlock[], layout?: PageRow["layout"], swipe?: PageButton): PageRow {
    // Out of sight, a swiped-for button has nowhere beside it to show what it answers.
    return compact({ kind: "row", id, blocks, layout, swipe: swipe && { ...swipe, answerAsToast: true } });
  },

  text(
    id: string,
    text: string,
    opts: Omit<PageText, "kind" | "id" | "text"> = {},
  ): PageText {
    return compact({ kind: "text", id, text, ...opts });
  },

  /** A page-level state with nothing else to do on it: icon, title and an optional second line. */
  status(
    id: string,
    icon: PageStatusIcon,
    text: string,
    opts: { detail?: string; level?: PageText["level"] } = {},
  ): PageText {
    return compact({ kind: "text", id, text, style: "status", icon, ...opts });
  },

  kv(id: string, items: PageKeyValueItem[]): PageKeyValue {
    return {
      kind: "kv",
      id,
      items: items.map((item) => compact(item)),
    };
  },

  banner(
    id: string,
    body: string,
    opts: Omit<PageBanner, "kind" | "id" | "body"> = {},
  ): PageBanner {
    return compact({ kind: "banner", id, body, ...opts });
  },

  divider(id: string): PageDivider {
    return { kind: "divider", id };
  },

  qr(id: string, items: PageQr["items"], opts: Omit<PageQr, "kind" | "id" | "items"> = {}): PageQr {
    return compact({ kind: "qr", id, items, ...opts });
  },

  image(
    id: string,
    url: string,
    opts: Omit<PageImage, "kind" | "id" | "url"> = {},
  ): PageImage {
    return compact({ kind: "image", id, url, ...opts });
  },

  input(
    id: string,
    opts: Omit<PageInputField, "kind" | "id"> = {},
  ): PageInputField {
    return compact({ kind: "input", id, ...opts });
  },

  select(
    id: string,
    options: PageSelectOption[],
    opts: Omit<PageSelectField, "kind" | "id" | "options"> = {},
  ): PageSelectField {
    return compact({
      kind: "select",
      id,
      ...opts,
      options: options.map((opt) => compact(opt)),
    });
  },

  toggle(
    id: string,
    label: string,
    opts: Omit<PageToggleField, "kind" | "id" | "label"> = {},
  ): PageToggleField {
    return compact({ kind: "toggle", id, label, ...opts });
  },

  stepper(id: string, opts: Omit<PageStepper, "kind" | "id">): PageStepper {
    return compact({ kind: "stepper", id, ...opts });
  },

  tally(id: string, opts: Omit<PageTally, "kind" | "id">): PageTally {
    return compact({ kind: "tally", id, ...opts });
  },

  upload(id: string, opts: Omit<PageUploadField, "kind" | "id">): PageUploadField {
    return compact({ kind: "upload", id, ...opts });
  },

  copy(id: string, text: string, opts: Omit<PageCopy, "kind" | "id" | "text">): PageCopy {
    return compact({ kind: "copy", id, text, ...opts });
  },

  links(id: string, items: PageLinks["items"], opts: Omit<PageLinks, "kind" | "id" | "items"> = {}): PageLinks {
    return compact({ kind: "links", id, items, ...opts });
  },

  segments(id: string, selected: string, items: PageSegments["items"], style?: PageSegments["style"]): PageSegments {
    return compact({ kind: "segments", id, selected, items, style });
  },

  consent(id: string, text: string): PageConsent {
    return { kind: "consent", id, text };
  },

  button(
    id: string,
    label: string,
    action: string,
    opts: Omit<PageButton, "kind" | "id" | "label" | "action" | "enabled" | "needsLocation"> & {
      enabled?: boolean;
      needsLocation?: boolean;
    } = {},
  ): PageButton {
    return compact({
      kind: "button",
      id,
      label,
      action,
      ...opts,
      enabled: opts.enabled ?? true,
      needsLocation: opts.needsLocation ?? false,
    });
  },

  bill(
    id: string,
    opts: Omit<PageBill, "kind" | "id">,
  ): PageBill {
    return compact({ kind: "bill", id, ...opts });
  },

  list(
    id: string,
    items: PageListItem[],
    opts: Omit<PageList, "kind" | "id" | "items"> = {},
  ): PageList {
    return compact({
      kind: "list",
      id,
      items: items.map((item) => compact({ ...item, ...(item.open ? { open: compact(item.open) } : {}) })),
      ...opts,
    });
  },
};
