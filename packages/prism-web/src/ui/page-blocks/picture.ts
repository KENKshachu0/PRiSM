/** Turns a picked file into an `upload` field's value: an image data URL no larger than the field takes. */
export const UPLOAD_TYPES = ["image/png", "image/jpeg", "image/webp"];

export type Picture = { ok: true; url: string } | { ok: false; reason: "unsupported" | "tooLarge" | "unreadable" };

/** Progressively smaller renderings tried for a picture over the limit. The first keeps a phone screenshot at its own size. */
const SHRINK_STEPS = [
  { edge: 3200, quality: 0.9 },
  { edge: 2400, quality: 0.85 },
  { edge: 1800, quality: 0.82 },
  { edge: 1400, quality: 0.78 },
  { edge: 1000, quality: 0.72 },
];

function readDataUrl(blob: Blob): Promise<Picture> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(typeof reader.result === "string" ? { ok: true, url: reader.result } : { ok: false, reason: "unreadable" });
    reader.onerror = () => resolve({ ok: false, reason: "unreadable" });
    reader.readAsDataURL(blob);
  });
}

export async function pictureDataUrl(file: File, maxBytes: number): Promise<Picture> {
  if (!UPLOAD_TYPES.includes(file.type)) return { ok: false, reason: "unsupported" };
  if (file.size <= maxBytes) return readDataUrl(file);
  // A phone screenshot is often several megabytes: it is re-encoded rather than refused.
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  try {
    for (const { edge, quality } of SHRINK_STEPS) {
      const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) return { ok: false, reason: "unreadable" };
      // JPEG has no transparency, which would otherwise come out black.
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= maxBytes) return readDataUrl(blob);
    }
    return { ok: false, reason: "tooLarge" };
  } finally {
    bitmap.close();
  }
}
