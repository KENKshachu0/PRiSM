/** A name a chat platform reported, trimmed to what is kept; null when it says nothing. */
export function chatName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const text = name.replace(/\s+/g, " ").trim().slice(0, 80);
  return text || null;
}
