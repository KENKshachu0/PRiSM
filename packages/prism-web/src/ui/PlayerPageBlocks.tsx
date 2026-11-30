import { useEffect, useRef, useState, type ReactNode } from "react";
import { allPageBlocks, shownFooter, type Page, type PageCelebration, type PageFieldValue, type PageTarget } from "@prism/page-protocol";
import { useNoticeTemplates } from "./NoticeProvider";
import { StatusView } from "./page-blocks/StatusView";
import { BlockList } from "./page-blocks/BlockView";
import { PageContext } from "./page-blocks/page-context";
import { usePageActions, type Act } from "./page-blocks/use-page-actions";
import { usePageForm } from "./page-blocks/use-page-form";
import type { ActionAnswer } from "./player-page";
import { SessionPasskeySetup } from "./SessionPasskeySetup";

/**
 * Draws the page. Only what the player is in the middle of is kept here; each
 * kind of block is its own component in `page-blocks/`.
 */
export function PlayerPageBlocks({
  page,
  ticket = "",
  act,
  read,
  cardAsks = 0,
  onExpired = () => {},
  openTarget,
  closeSheet,
  initialValues,
  onValues,
  loadMore,
  loadingMoreId,
  loadMoreError,
  onCelebrate,
  onBusyChange,
  disabled = false,
  bodyClassName = "device-controls",
  bodyPrefix,
  footerClassName,
  wrapPasskey = true,
}: {
  page: Page;
  ticket?: string;
  act: Act;
  read: () => Promise<void>;
  cardAsks?: number;
  onExpired?: () => void;
  openTarget?: (target: PageTarget) => void;
  closeSheet?: () => void;
  /** What the player had entered when this page was last on screen, such as before drilling into another. */
  initialValues?: Record<string, PageFieldValue>;
  onValues?: (values: Record<string, PageFieldValue>) => void;
  loadMore?: (blockId: string, target: PageTarget) => void;
  loadingMoreId?: string | null;
  loadMoreError?: { blockId: string; message: string } | null;
  onCelebrate?: (celebration: PageCelebration, answer: ActionAnswer) => void;
  onBusyChange?: (busy: boolean) => void;
  disabled?: boolean;
  bodyClassName?: string;
  bodyPrefix?: ReactNode;
  footerClassName?: string;
  wrapPasskey?: boolean;
}) {
  useNoticeTemplates(page.clientNotices);
  const [cardsBusy, setCardsBusy] = useState(false);
  const [uploadsBusy, setUploadsBusy] = useState(false);
  const [addingCard, setAddingCard] = useState(false);
  const [soleBlockId, setSoleBlockId] = useState<string | null>(null);
  const refresh = () => void read();
  const blocks = allPageBlocks(page);
  const form = usePageForm(blocks, initialValues);
  useEffect(() => { onValues?.(form.edits); }, [form.edits, onValues]);
  const actions = usePageActions({ blocks, act, onExpired, onRefresh: refresh, onCelebrate, cardsBusy: cardsBusy || uploadsBusy, disabled });

  useEffect(() => {
    onBusyChange?.(!!actions.busy);
  }, [actions.busy, onBusyChange]);
  // An error stays until the player acts again, and editing a field is acting.
  const { dropError } = actions;
  // By content: a page that comes back after an action rebuilds the values object.
  // Pictures are told apart by length and tail: serialising megabytes on every draw is slow.
  const typedNow = JSON.stringify(form.values, (_key, value) =>
    typeof value === "string" && value.length > 256 ? `${value.length}:${value.slice(-64)}` : value);
  const typed = useRef(typedNow);
  useEffect(() => {
    if (typed.current === typedNow) return;
    typed.current = typedNow;
    dropError();
  }, [typedNow, dropError]);

  const contextValue = {
    page, ticket, form, actions, act, refresh, cardAsks, onExpired,
    setCardsBusy, setUploadsBusy, addingCard, setAddingCard, soleBlockId, setSoleBlockId,
    openTarget, closeSheet, loadMore, loadingMoreId, loadMoreError,
  };

  // The page's own footer and the picked tabs', without what a quantity hides.
  const footer = shownFooter(page, form.values);
  const footerBlocks = footer.length > 0 && (
    <PageContext.Provider value={{ ...contextValue, noticeAboveButton: true }}>
      <BlockList blocks={footer} depth={0} />
    </PageContext.Provider>
  );

  if (actions.pageNotice) return <StatusView icon="unavailable" title={actions.pageNotice.title ?? actions.pageNotice.body} detail={actions.pageNotice.title ? actions.pageNotice.body : undefined}><button className="session-action" onClick={() => { actions.dropError(); refresh(); }}>{actions.pageNotice.actions[0]?.label}</button></StatusView>;

  const drawn = (
    <PageContext.Provider value={contextValue}>
      <div className={bodyClassName}>
        {bodyPrefix}
        <BlockList blocks={page.blocks} depth={0} />
      </div>
      {footerBlocks && (
        footerClassName ? <footer className={footerClassName}>{footerBlocks}</footer> : footerBlocks
      )}
    </PageContext.Provider>
  );
  // Binding a passkey is offered once there is something to protect.
  return wrapPasskey && page.offerPasskeySetup ? <SessionPasskeySetup>{drawn}</SessionPasskeySetup> : drawn;
}
