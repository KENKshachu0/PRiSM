import { useEffect, useId, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { CircleAlert, Loader2, Plus, X } from "lucide-react";
import type { PageUploadField } from "@prism/page-protocol";
import { InlineNoticeLine } from "./notices";
import { usePageContext } from "./page-context";
import { pictureDataUrl, UPLOAD_TYPES } from "./picture";

/**
 * The preset picture field: pick or drop, then enlarge or remove. Pictures sit as upright
 * thumbnails in one row, with a slot to add more while there is room. Its words come with it.
 */
export function UploadBlock({ block }: { block: PageUploadField }) {
  const { form, actions } = usePageContext();
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const lightbox = useRef<HTMLDialogElement>(null);
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState("");
  const [dragging, setDragging] = useState(false);
  const [enlarged, setEnlarged] = useState<string | null>(null);
  const raw = form.values[block.id];
  const pictures = Array.isArray(raw) ? raw : [];
  const room = block.maxFiles - pictures.length;
  const disabled = actions.blocked || block.enabled === false || reading;

  useEffect(() => {
    const dialog = lightbox.current;
    if (!dialog) return;
    if (enlarged) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [enlarged]);

  function remove(url: string) {
    form.setValue(block.id, pictures.filter((picture) => picture !== url));
    setProblem("");
  }

  async function take(files: FileList | undefined | null) {
    const picked = Array.from(files ?? []);
    if (!picked.length || disabled) return;
    setReading(true);
    setProblem(picked.length > room ? block.errors.tooMany : "");
    const next = [...pictures];
    for (const file of picked.slice(0, Math.max(0, room))) {
      const picture = await pictureDataUrl(file, block.maxBytes);
      if (!picture.ok) setProblem(block.errors[picture.reason]);
      // The same picture twice is the same receipt twice.
      else if (!next.includes(picture.url)) next.push(picture.url);
    }
    setReading(false);
    if (input.current) input.current.value = "";
    form.setValue(block.id, next);
  }

  function drop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setDragging(false);
    void take(event.dataTransfer.files);
  }

  /** The lightbox sits inside the sheet's dialog, which must not take its clicks and Escape as its own. */
  function dismiss(event: { stopPropagation(): void; preventDefault(): void }) {
    event.preventDefault();
    event.stopPropagation();
    setEnlarged(null);
  }

  const note = actions.noteFor(block.id);
  return (
    <div
      className="page-field page-upload"
      onDragOver={(event) => {
        event.preventDefault();
        if (!disabled && room > 0) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={drop}
    >
      <input
        ref={input}
        id={inputId}
        type="file"
        accept={UPLOAD_TYPES.join(",")}
        multiple={room > 1}
        disabled={disabled || room <= 0}
        className="sr-only"
        onChange={(event) => void take(event.target.files)}
      />
      <div className="page-upload-head">
        <strong>{block.label}</strong>
        {block.maxFiles > 1 && <span>{pictures.length}/{block.maxFiles}</span>}
        {block.hint && <small>{block.hint}</small>}
      </div>
      <div className="page-upload-tiles">
        {pictures.map((url) => (
          <div key={url} className="page-upload-tile">
            <button type="button" className="page-upload-picture focus-ring" aria-label={block.previewLabel} onClick={() => setEnlarged(url)}>
              <img src={url} alt={block.previewLabel} />
            </button>
            <button type="button" className="page-upload-remove focus-ring" aria-label={block.removeLabel} disabled={disabled} onClick={() => remove(url)}>
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        ))}
        {room > 0 && (
          <label htmlFor={inputId} className="page-upload-tile page-upload-add" data-dragging={dragging} data-disabled={disabled} aria-label={block.addLabel}>
            {reading ? <Loader2 size={22} className="animate-spin" aria-hidden="true" /> : <Plus size={24} aria-hidden="true" />}
          </label>
        )}
      </div>
      {problem && (
        <p className="inline-notice" data-level="error" role="alert">
          <CircleAlert size={18} className="inline-notice-icon" aria-hidden="true" />
          <span>{problem}</span>
        </p>
      )}
      {note && <InlineNoticeLine note={note} />}
      <dialog
        ref={lightbox}
        className="page-upload-lightbox"
        aria-label={block.previewLabel}
        onCancel={dismiss}
        onClick={(event: MouseEvent) => dismiss(event)}
      >
        {enlarged && (
          <>
            <button type="button" className="focus-ring" aria-label={block.closeLabel} onClick={dismiss}>
              <X size={20} />
            </button>
            <img src={enlarged} alt={block.previewLabel} />
          </>
        )}
      </dialog>
    </div>
  );
}
