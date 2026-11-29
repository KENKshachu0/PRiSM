import jsQR from "jsqr";

/** Decode locally: the original payment images never leave the merchant's browser. */
export async function readPaymentQrLinks(files: File[]): Promise<string[]> {
  if (files.length > 4) throw new Error("Too many QR images");
  const links: string[] = [];
  for (const file of files) {
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 20 * 1024 * 1024) throw new Error("Unsupported image");
    const bitmap = await createImageBitmap(file);
    try {
      const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("No canvas");
      context.fillStyle = "white";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
      const value = jsQR(pixels.data, pixels.width, pixels.height)?.data;
      if (!value || value.length > 2048 || new TextEncoder().encode(value).length > 2048 || !["http:", "https:", "wxp:", "weixin:", "alipay:", "alipays:"].includes(new URL(value).protocol)) throw new Error("No payment link");
      links.push(value);
    } finally { bitmap.close(); }
  }
  return [...new Set(links)];
}
