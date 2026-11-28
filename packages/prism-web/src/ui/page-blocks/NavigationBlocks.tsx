import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import type { PageCopy, PageLinks, PageSegments } from "@prism/page-protocol";
import { usePageContext } from "./page-context";

/** Preset blocks that run no server action: tabs, text to copy, and links out. */
export function SegmentsBlock({ block }: { block: PageSegments }) {
  const { actions, replaceTarget } = usePageContext();
  return (
    <div className="page-segments" role="tablist">
      {block.items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          className="focus-ring"
          aria-selected={item.id === block.selected}
          disabled={actions.blocked}
          onClick={() => { if (item.id !== block.selected) replaceTarget?.(item.open); }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

export function CopyBlock({ block }: { block: PageCopy }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="page-copy">
      <header>
        {block.title && <h3>{block.title}</h3>}
        <button
          type="button"
          className="focus-ring"
          onClick={() => navigator.clipboard.writeText(block.text).then(() => setCopied(true), () => setCopied(false))}
        >
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          {copied ? block.copiedLabel : block.copyLabel}
        </button>
      </header>
      <p>{block.text}</p>
    </div>
  );
}

export function LinksBlock({ block }: { block: PageLinks }) {
  return (
    <section className="page-links">
      {block.title && <h3>{block.title}</h3>}
      {block.items.filter((item) => /^https?:\/\//i.test(item.url)).map((item) => (
        <a key={item.id} className="focus-ring" href={item.url} target="_blank" rel="noopener noreferrer">
          {item.label}
          <span aria-hidden="true">↗</span>
        </a>
      ))}
    </section>
  );
}
