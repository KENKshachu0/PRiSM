import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { pickedTab, type PageCopy, type PageLinks, type PageSegments } from "@prism/page-protocol";
import { BlockList } from "./BlockView";
import { usePageContext } from "./page-context";

/** Preset blocks that run no server action: tabs, text to copy, and links out. */
export function SegmentsBlock({ block, depth }: { block: PageSegments; depth: number }) {
  const { form } = usePageContext();
  const shown = pickedTab(block, form.values);
  return (
    <div className="page-tabs">
      <div className="page-segments" role="tablist">
        {block.items.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            className="focus-ring"
            aria-selected={item.id === shown?.id}
            // Its content is already here: picking it reads nothing, so nothing else holds it up.
            onClick={() => form.setValue(block.id, item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {shown && <BlockList blocks={shown.blocks} depth={depth + 1} />}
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
