import { useEffect, useId, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { CircleAlert, ImagePlus, Loader2, Maximize2, RefreshCw, Trash2, X } from "lucide-react";
import type { PageUploadField } from "@prism/page-protocol";
import { InlineNoticeLine } from "./notices";
import { usePageContext } from "./page-context";
import { pictureDataUrl, UPLOAD_TYPES } from "./picture";

/** The preset picture field: pick or drop, preview, enlarge, replace or remove. Its words come with it. */
export function UploadBlock({ block }: { block: PageUploadField }) {
  const { form, actions } = usePageContext();
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const lightbox = useRef<HTMLDialogElement>(null);
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState("");
  const [dragging, setDragging] = useState(false);
  const [enlarged, setEnlarged] = useState(false);
  const raw = form.values[block.id];
  const value = typeof raw === "string" ? raw : "";
  const disabled = actions.blocked || block.enabled === false || reading;

  useEffect(() => {
    const dialog = lightbox.current;
    if (!dialog) return;
    if (enlarged && value) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [enlarged, value]);

  function clear() {
    form.setValue(block.id, "");
    setEnlarged(false);
    setProblem("");
    if (input.current) input.current.value = "";
  }

  async function take(file: File | undefined) {
    if (!file || disabled) return;
    setReading(true);
    setProblem("");
    const picture = await pictureDataUrl(file, block.maxBytes);
    setReading(false);
    if (input.current) input.current.value = "";
    if (picture.ok) form.setValue(block.id, picture.url);
    else {
      form.setValue(block.id, "");
      setProblem(block.errors[picture.reason]);
    }
  }

  function drop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setDragging(false);
    void take(event.dataTransfer.files?.[0]);
  }

  /** The lightbox sits inside the sheet's dialog, which must not take its clicks and Escape as its own. */
  function dismiss(event: { stopPropagation(): void; preventDefault(): void }) {
    event.preventDefault();
    event.stopPropagation();
    setEnlarged(false);
  }

  const note = actions.noteFor(block.id);
  return (
    <div className="page-field page-upload">
      <input
        ref={input}
        id={inputId}
        type="file"
        accept={UPLOAD_TYPES.join(",")}
        disabled={disabled}
        className="sr-only"
        onChange={(event) => void take(event.target.files?.[0])}
      />
      {!value ? (
        <label
          htmlFor={inputId}
          className="page-upload-drop"
          data-dragging={dragging}
          data-disabled={disabled}
          onDragOver={(event) => {
            event.preventDefault();
            if (!disabled) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={drop}
        >
          {reading ? <Loader2 size={22} className="animate-spin" aria-hidden="true" /> : <ImagePlus size={22} aria-hidden="true" />}
          <strong>{block.label}</strong>
          {block.hint && <small>{block.hint}</small>}
        </label>
      ) : (
        <div className="page-upload-preview">
          <button type="button" className="page-upload-picture focus-ring" aria-label={block.previewLabel} onClick={() => setEnlarged(true)}>
            <img src={value} alt={block.previewLabel} />
            <Maximize2 size={15} aria-hidden="true" />
          </button>
          <div className="page-upload-actions">
            <button type="button" className="focus-ring" disabled={disabled} onClick={() => input.current?.click()}>
              <RefreshCw size={14} aria-hidden="true" />
              {block.replaceLabel}
            </button>
            <button type="button" className="focus-ring is-danger" disabled={disabled} onClick={clear}>
              <Trash2 size={14} aria-hidden="true" />
              {block.removeLabel}
            </button>
          </div>
        </div>
      )}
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
        {value && (
          <>
            <button type="button" className="focus-ring" aria-label={block.closeLabel} onClick={dismiss}>
              <X size={20} />
            </button>
            <img src={value} alt={block.previewLabel} />
          </>
        )}
      </dialog>
    </div>
  );
}
