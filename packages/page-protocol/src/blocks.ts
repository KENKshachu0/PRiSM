/**
 * What a scanned page is made of. This is the one definition both the platform,
 * which generates pages, and the web client, which draws them, compile against;
 * the App Clip mirrors it in `PrismPage.swift`. `docs/player-page.md` has what
 * clients must do with it.
 *
 * Clients skip a `kind` they do not know, and match blocks by `id` from one read
 * to the next so what the player is in the middle of (a ticked box, a form
 * field, a spinner) survives. Text is already in the player's language.
 */

/** A localized interaction instruction from the server, also cached for client-side failures. */
export type PageNotice = {
  code: string;
  level: "success" | "info" | "error";
  display: "dialog" | "inline" | "none";
  presentation?: "page" | "status" | "field" | "control" | "toast";
  flow: "none" | "expired" | "refresh" | "signin";
  title: string | null;
  body: string;
  actions: { kind: "dismiss" | "retry" | "refresh" | "settings"; label: string }[];
  /** Field block that owns validation feedback. */
  fieldId?: string;
  /** null keeps the message until updated; missing supports older servers. */
  durationMs?: number | null;
  /** Hold a button result and disable that button for this long. Card errors can stay longer. */
  controlDurationMs?: number;
};

/** What a climate entity is doing and what it offers. */
export type ClimateState = {
  /** `off`, or the running HVAC mode such as `cool`, `heat`, `dry`, `fan_only`, `auto`. */
  mode: string;
  modes: string[];
  temperature: number | null;
  currentTemperature: number | null;
  minTemperature: number | null;
  maxTemperature: number | null;
  temperatureStep: number | null;
  fanMode: string | null;
  fanModes: string[];
};

export type PageTone = "default" | "muted" | "accent" | "success" | "warning" | "error" | "purple";

export type PageKeyValueIcon = "wallet" | "gift" | "coins" | "coupon" | "pass" | "ticket" | "asset";

/** The picture over a `status` text: what state the page is in, drawn by each client its own way. */
export type PageStatusIcon =
  | "blocked"
  | "waiting"
  | "scan"
  | "empty"
  | "unavailable"
  | "receipt"
  | "wallet"
  | "identity"
  | "options"
  | "success";

export type PageButtonIcon =
  | "coin"
  | "power"
  | "door"
  | "plus"
  | "refresh"
  | "game"
  | "check"
  | "lock"
  | "info"
  | "warning"
  | "close"
  | "arrow-right"
  | "minus"
  | "trash"
  /** Going back, drawn as the platform draws it. */
  | "back";

/** `capsule` is a small centred button sized to its label, for what the page does not push. */
export type PageButtonStyle = "primary" | "destructive" | "capsule";

export type PageButtonConfirm = {
  title: string;
  body: string;
  /** The id of a `tally` on the page: `{total}` in `body` is replaced by what it adds up to now. */
  tally?: string;
  confirmLabel: string;
  cancelLabel: string;
  destructive?: boolean;
};

/**
 * Pressing the button lists these choices, and picking one sends the button's action with that
 * value. It does not say how the button looks: that is `style`.
 */
export type PageButtonMenu = {
  title: string;
  /** Payload key the picked value is sent under. */
  field: string;
  /** The current choice: marked, and picking it again does nothing. */
  selected?: string;
  /** An option's `confirm` is asked after picking it, instead of the button's. */
  options: Array<PageSelectOption & { confirm?: PageButtonConfirm }>;
};

export type PageButtonWait = { ms: number; timeoutMessage: string; notice?: PageNotice };

export type PageButton = {
  kind: "button";
  id: string;
  label: string;
  /** Replaces `label` once the action has answered with a `code`. */
  againLabel?: string;
  icon?: PageButtonIcon;
  style?: PageButtonStyle;
  /**
   * `compact` is a small pill as wide as its content, such as the action at the end of a bar.
   * `icon` is a small round button that draws `icon` alone; `label` is its accessible name.
   * Neither dims while some other action is running, only when it is not `enabled`.
   */
  size?: "compact" | "icon";
  enabled: boolean;
  action: string;
  /** The answer shows on the button for a moment instead of under it. */
  answerOnButton?: boolean;
  /**
   * What the action answers, and what stops it, shows as a toast instead of beside the button, such as
   * where there is no room there. A notice for the whole page or for a field keeps its own place.
   */
  answerAsToast?: boolean;
  /** Hides this button while adding a card on the reader. */
  hideDuringCapture?: boolean;
  /** Waits for the page to move off this button before reporting a timeout. */
  wait?: PageButtonWait;
  /** Block IDs of form fields (`input`, `select`, `toggle`, `consent`) to validate and include in `payload`. */
  collect?: string[];
  /**
   * Pressing it opens this page one level down, with the way back the client draws, and sends nothing.
   * `action` is then `page.open`. What it `collect`s goes with the target as its `values`.
   */
  open?: PageTarget;
  /**
   * Pressing it changes what the client keeps for `field` and sends nothing; `action` is then `page.set`.
   * A number sets a `stepper`, such as taking a line out of a cart. A string picks the item of that id in
   * `segments`, such as going from a catalog to its cart.
   */
  set?: { field: string; value: number | string };
  /** Confirmation modal shown before dispatching the action. */
  confirm?: PageButtonConfirm;
  menu?: PageButtonMenu;
  /** Sent back as they are with the action. `sheet.close` is the one action a client runs itself: it closes the sheet. */
  payload?: Record<string, unknown>;
  /** The block that must be agreed to first; the action then carries `consent: true`. */
  requires?: string;
  needsLocation: boolean;
};

export type PageText = {
  kind: "text";
  id: string;
  text: string;
  /**
   * `status` is a page-level state with nothing else to do (disabled, waiting for the machine,
   * scan to start, nothing here yet): a centred icon, `text` as its title and an optional `detail`.
   * Clients that predate it draw `text` alone as a centred subtitle.
   */
  /** `count` is a number that changes in place: heavier, centred, in digits of one width. */
  style?: "heading" | "body" | "caption" | "status" | "count";
  level?: "error" | "muted";
  /** With `style: "status"`. */
  icon?: PageStatusIcon;
  /** With `style: "status"`: a second, quieter line. */
  detail?: string;
};

export type PageConsent = {
  kind: "consent";
  id: string;
  text: string;
};

export type PageSection = {
  kind: "section";
  id: string;
  title?: string;
  subtitle?: string;
  /**
   * `item` is the text of one entry, such as a product and its price: a smaller title, the rest close under it.
   * `tile` is one entry as a small card, such as in a `grid` row: that text, then its blocks at the bottom end.
   */
  style?: "card" | "plain" | "item" | "tile";
  /** `large` makes `title` the heading of what is on screen, such as the cart's. */
  titleSize?: "large";
  /** The client shows or hides the whole section as quantities change. */
  when?: PageWhen;
  blocks: PageBlock[];
};

export type PageRow = {
  kind: "row";
  id: string;
  /**
   * Without it the blocks share the width equally. Both layouts centre them vertically and never wrap:
   * `trailing` gives the last block only the width it needs and the others the rest;
   * `inline` gives every block only the width it needs, close together, such as a count between two buttons.
   * `grid` is two columns of equal width and height, also on a narrow screen; a lone block keeps to its column.
   * A layout only places blocks; how each looks is its own `style`.
   */
  layout?: "trailing" | "inline" | "grid";
  /**
   * An action on the whole row, such as deleting it, which stays out of sight until the row is swiped
   * towards its start. A short swipe leaves the button showing, with its `icon`, `label` and `style`;
   * swiping far across runs it at once, so it takes no `confirm`. There is nowhere beside a hidden
   * button to show what it answers, so give it `answerAsToast`.
   * A client that predates it draws the row alone: do not make it the only way to do something.
   */
  swipe?: PageButton;
  blocks: PageBlock[];
};

export type PageKeyValueItem = {
  id?: string;
  label: string;
  value: string;
  tone?: PageTone;
  icon?: PageKeyValueIcon;
  badge?: string;
  badgeTone?: PageTone;
};

export type PageKeyValue = {
  kind: "kv";
  id: string;
  items: PageKeyValueItem[];
};

export type PageBanner = {
  kind: "banner";
  id: string;
  title?: string;
  body: string;
  level?: "info" | "success" | "warning" | "error";
};

export type PageDivider = {
  kind: "divider";
  id: string;
};

/**
 * QR codes the client draws itself, one at a time. With more than one, pill buttons labelled by
 * `items`, stacked beside the code on its left and no taller than it, pick which is shown (they scroll
 * when they do not all fit); the client keeps that choice and nothing is read again. It starts on the
 * first. `color` (`#RRGGBB`) fills the picked pill and tints the dot on the others; without one, grey.
 */
export type PageQr = {
  kind: "qr";
  id: string;
  items: Array<{ id: string; label: string; value: string; color?: string }>;
  /** A quiet line under the code. */
  caption?: string;
};

export type PageImage = {
  kind: "image";
  id: string;
  url: string;
  alt?: string;
  aspectRatio?: number;
};

export type PageInputField = {
  kind: "input";
  id: string;
  name?: string;
  label?: string;
  placeholder?: string;
  inputType?: "text" | "number";
  defaultValue?: string;
  required?: boolean;
  maxLength?: number;
  helperText?: string;
  enabled?: boolean;
};

export type PageSelectOption = {
  value: string;
  label: string;
  detail?: string;
  disabled?: boolean;
};

export type PageSelectField = {
  kind: "select";
  id: string;
  name?: string;
  label?: string;
  style?: "list" | "segmented";
  options: PageSelectOption[];
  defaultValue?: string;
  required?: boolean;
  enabled?: boolean;
};

export type PageToggleField = {
  kind: "toggle";
  id: string;
  name?: string;
  label: string;
  description?: string;
  defaultValue?: boolean;
  required?: boolean;
  enabled?: boolean;
};

/**
 * Pictures, shown as upright thumbnails (they are mostly phone screenshots). The value and what is
 * submitted are always a list of image data URLs, in the order picked.
 */
export type PageUploadField = {
  /** POST { proof: data URL } to this same-origin API path; collect the returned key. GET /:key restores a preview. */
  uploadUrl?: string;
  /** Bytes have been sent; waiting for the server to return the key. */
  processingLabel?: string;
  kind: "upload";
  id: string;
  name?: string;
  label: string;
  hint?: string;
  required?: boolean;
  enabled?: boolean;
  /** The most pictures it takes. */
  maxFiles: number;
  /** Largest decoded image each picture may be. */
  maxBytes: number;
  addLabel: string;
  previewLabel: string;
  removeLabel: string;
  closeLabel: string;
  errors: { unsupported: string; tooLarge: string; unreadable: string; tooMany: string };
};

/** Text the player takes elsewhere, such as where to pay. */
export type PageCopy = {
  kind: "copy";
  id: string;
  title?: string;
  text: string;
  copyLabel: string;
  copiedLabel: string;
};

/** Pages outside the platform, opened in the browser. Clients open only `http(s)` addresses. */
export type PageLinks = {
  kind: "links";
  id: string;
  title?: string;
  items: Array<{ id: string; label: string; url: string }>;
};

/**
 * Tabs over content the page already holds: picking one shows its `blocks` and asks the server for
 * nothing. The client keeps the pick like a form value, starting on `selected`. The picked item's
 * `footer` is drawn after the page's own.
 */
export type PageSegments = {
  kind: "segments";
  id: string;
  selected: string;
  /**
   * `screens` draws no tabs: the items are the screens of one page, moved between by buttons that `set`
   * this block. The client animates the move by the items' order, a later one coming in from the end.
   * Footer blocks of two screens with the same `id` are one block that changes shape.
   */
  style?: "screens";
  items: Array<{ id: string; label: string; blocks: PageBlock[]; footer?: PageBlock[] }>;
};

/**
 * A quantity the client keeps: a round add button which grows into "− count +". Nothing is sent as it
 * changes; a button that `collect`s it sends the number. Two with the same `id`, such as one product
 * listed under two tabs, are one quantity.
 */
export type PageStepper = {
  kind: "stepper";
  id: string;
  name?: string;
  /** Where it starts; a client that already holds a number for this `id` keeps its own. */
  value: number;
  /** The most it goes to; the add button is disabled there. */
  max: number;
  /** Accessible names of the two buttons. */
  addLabel: string;
  removeLabel: string;
  /** What one of it adds to a `tally`, in whole minor units of each unit. */
  amounts?: Array<{ unit: string; value: number }>;
};

/**
 * What the page's steppers add up to, worked out by the client as they change and drawn like an `item`
 * section: the total as its title, `subtitle` under it. Each stepper counts once.
 */
export type PageTally = {
  kind: "tally";
  id: string;
  /**
   * In the order they are written. `{amount}` in `template` is the sum divided by `scale`, with
   * exactly `decimals` places when given and no trailing zeros otherwise. A unit adding up to nothing
   * is left out.
   */
  units: Array<{ id: string; template: string; scale: number; decimals?: number }>;
  separator: string;
  /** The title when nothing adds up to anything. */
  emptyTitle: string;
  /** `{count}` is how many things the steppers hold together. */
  subtitle?: string;
};

/** Shown while any of these steppers holds something, or while none of them does. */
export type PageWhen = { any: string[] } | { none: string[] };

export type PageSignInMethod = {
  id: string;
  provider: "munet" | "passkey";
  label: string;
  busyLabel: string;
  style?: "primary";
  unsupportedText?: string;
};

export type PageSignIn = {
  kind: "signin";
  id: string;
  methods: PageSignInMethod[];
};

export type PageBinding = {
  kind: "binding";
  id: string;
  title: string;
  expiresLabel: string;
  copyLabel: string;
  copiedLabel: string;
  retryLabel: string;
};

export type PagePricingLabels = {
  title: string;
  sharedCapsTitle: string;
  stoppedTitle: string;
  startedTag: string;
  keptTag: string;
  fixedFee: string;
  notBilled: string;
  notCovered: string;
  uncapped: string;
  capReached: string;
  accumulated: string;
  cap: string;
  minuteUnit: string;
  listSeparator: string;
};

export type PagePricing = {
  kind: "pricing";
  id: string;
  rules: unknown;
  changes: unknown;
  labels: PagePricingLabels;
};

export type PageClimateMode = {
  value: string;
  label: string;
  icon?: "cool" | "heat" | "dry" | "fan" | "auto";
};

export type PageClimateFan = {
  value: string;
  label: string;
};

export type PageClimate = {
  kind: "climate";
  id: string;
  state: ClimateState | null;
  needsLocation: boolean;
  title: string;
  unknownStatus: string;
  offLabel: string;
  roomText: string | null;
  currentModeLabel: string | null;
  turnOnLabel: string;
  turnOffLabel: string;
  temperatureLabel: string;
  lowerTemperatureLabel: string;
  raiseTemperatureLabel: string;
  modeLabel: string;
  fanLabel: string;
  modes: PageClimateMode[];
  fanModes: PageClimateFan[];
  actions: {
    on: string;
    off: string;
    setMode: string;
    setTemperature: string;
    setFanMode: string;
  };
};

export type PageCardsAction = {
  id: string;
  label: string;
  action: "cards.capture" | "cards.reload";
  style?: "primary";
};

export type PageCardsCapture = {
  title: string;
  addLabel: string;
  startingText: string;
  waitingText: string;
  cancelLabel: string;
  doneLabel: string;
  leftPageText: string;
  outcomes: {
    added: string;
    taken: string;
    unsupported: string;
    expired: string;
  };
};

export type PageCards = {
  kind: "cards";
  id: string;
  enabled: boolean;
  capture: boolean;
  action: string;
  needsLocation: boolean;
  title: string;
  loadingLabel: string;
  locatingLabel: string;
  swipingLabel: string;
  endingTemplate: string;
  empty: { text: string; actions: PageCardsAction[] };
  loadError: { title: string; actions: PageCardsAction[] };
  captureUi?: PageCardsCapture;
};

export type PageTable = {
  kind: "table";
  id: string;
  title: string;
  status: string;
  capacity: number;
  emptyLabel: string;
  mineLabel: string;
  seats: Array<{ name: string; mine: boolean }>;
};

export type PageBillLabels = {
  totalLabel: string;
  legendLabel: string;
  billingLegend: string;
  cappedLegend: string;
  settledTitle: string;
  balanceAfterLabel: string;
  headings: { current: string; end: string; start: string; switch: string; over: string };
  capFullSuffix: string;
  capUntilLabel: string;
  newDayLabel: string;
  hourUnit: string;
  minuteUnit: string;
  billingUnitLabel: string;
  estimateError: string;
  retryLabel: string;
};

export type PageBill = {
  kind: "bill";
  id: string;
  mode: "live" | "settled";
  timeZone?: string;
  /** Live billing snapshot for client-side worker/engine estimation (avoids Worker CPU load). */
  billingInputs?: { playerId: string; billingSnapshot: unknown };
  /** Precomputed preview (always set for `settled`; fallback for `live` when client billing is unavailable). */
  preview?: unknown;
  settledAt?: string;
  balanceAfter?: number | null;
  labels: PageBillLabels;
};

export type PageTarget = {
  view: string;
  item?: string;
  cursor?: string;
  /** What a button with `open` collected: sent with the read, so the page can be made from it. */
  values?: Record<string, number>;
};

export type PageListItem = {
  id: string;
  /** Optional section header label; consecutive items with the same group share a grouped card. */
  group?: string;
  title: string;
  /** Optional muted inline annotation next to title (e.g. stay duration). */
  titleMeta?: string;
  subtitle?: string;
  titleTimestamp?: string;
  subtitleTimestamp?: string;
  subtitlePrefix?: string;
  trailing?: string;
  /** Optional muted strikethrough value beneath trailing (e.g. pre-discount subtotal). */
  trailingStrikethrough?: string;
  open?: PageTarget;
};

export type PageList = {
  kind: "list";
  id: string;
  items: PageListItem[];
  /** `grid` draws the items as two columns of cards, `trailing` under the title. Rows otherwise. */
  layout?: "grid";
  timeZone?: string;
  emptyText?: string;
  emptyIcon?: "receipt" | "inbox";
  moreLabel?: string;
  moreTarget?: PageTarget;
};

export type PageAccountTab = { id: string; label: string };

export type PageAccountMenu = {
  billingBadge?: string;
  tabs: PageAccountTab[];
  logoutLabel: string;
};

export type PageCelebration = {
  title: string;
  subtitle: string;
  effect?: "checkout";
};

export type PageBlock =
  | PageButton
  | PageText
  | PageConsent
  | PageSection
  | PageRow
  | PageKeyValue
  | PageBanner
  | PageDivider
  | PageQr
  | PageImage
  | PageInputField
  | PageSelectField
  | PageToggleField
  | PageUploadField
  | PageCopy
  | PageLinks
  | PageSegments
  | PageStepper
  | PageTally
  | PageSignIn
  | PageBinding
  | PagePricing
  | PageClimate
  | PageTable
  | PageBill
  | PageList
  /** Where the player's cards go. The cards themselves are read when the page opens, not with it. */
  | PageCards;
export type Page = {
  shop: string;
  shopCode: string;
  heroUrl: string | null;
  resource: string;
  publicId: string;
  /** The player has something billing at this shop, here or elsewhere. */
  billingActive: boolean;
  /** There is something to use here, so a player who just signed in may be offered a passkey first. */
  offerPasskeySetup: boolean;
  title?: string;
  backLabel?: string;
  /** This ends what led here, such as a receipt: no way back to the step before it is offered. */
  hidesBack?: boolean;
  accountMenu?: PageAccountMenu;
  clientNotices?: Record<string, PageNotice>;
  blocks: PageBlock[];
  footer?: PageBlock[];
};

/** A door code, shown above the button that asked for it until it expires. It exists only in that action's answer. */
export type PageCode = { title: string; value: string; expiresAt: string; expiresLabel: string; hint: string };
