import { useEffect, useRef, useState, type CSSProperties } from "react";
import { QRCodeSVG } from "qrcode.react";
import type { PageQr } from "@prism/page-protocol";

/** Marks which edges of the scrolling column have more behind them, for the fade there. */
function markEdges(list: HTMLElement) {
  list.toggleAttribute("data-more-above", list.scrollTop > 1);
  list.toggleAttribute("data-more-below", list.scrollTop + list.clientHeight < list.scrollHeight - 1);
}

/** One code at a time. Which one is shown stays here: picking reads nothing and leaves the form alone. */
export function QrBlock({ block }: { block: PageQr }) {
  const [picked, setPicked] = useState<string>();
  const shown = block.items.find((item) => item.id === picked) ?? block.items[0];
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { if (list.current) markEdges(list.current); });
  if (!shown) return null;
  return (
    <figure className="page-qr">
      {block.items.length === 1 && <strong>{shown.label}</strong>}
      {/* A code is square: the choices stack in the room beside it, no taller than it, and scroll past that. */}
      <div className="page-qr-picker">
        {block.items.length > 1 && (
          <div className="page-qr-choices">
            <div ref={list} role="tablist" aria-orientation="vertical" onScroll={(event) => markEdges(event.currentTarget)}>
              {block.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  className="focus-ring"
                  aria-selected={item.id === shown.id}
                  style={item.color ? ({ "--qr-color": item.color } as CSSProperties) : undefined}
                  onClick={(event) => {
                    setPicked(item.id);
                    // A pill half out of the scrolling column is brought fully in.
                    event.currentTarget.scrollIntoView({ block: "nearest" });
                  }}
                >
                  <i aria-hidden="true" />
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="page-qr-code">
          <QRCodeSVG value={shown.value} size={176} level="M" marginSize={2} title={shown.label} />
        </div>
      </div>
      {block.caption && <figcaption>{block.caption}</figcaption>}
    </figure>
  );
}
