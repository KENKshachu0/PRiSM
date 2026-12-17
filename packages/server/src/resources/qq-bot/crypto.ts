/**
 * Tencent QQ Bot Open Platform Webhook v2 Ed25519 signing and signature verification.
 */
import { createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from "node:crypto";

/** ASN.1 DER prefix for a 32-byte raw Ed25519 PKCS#8 private key (RFC 8410). */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Derive the 32-byte Ed25519 seed from a QQ Bot secret by repeating until >= 32 bytes. */
export function deriveQqEd25519Seed(botSecret: string): Uint8Array {
  if (!botSecret) throw new Error("QQ Bot secret must not be empty");
  let seed = botSecret;
  while (Buffer.byteLength(seed, "utf8") < 32) {
    seed = seed.repeat(2);
  }
  return new Uint8Array(Buffer.from(seed, "utf8").subarray(0, 32));
}

function ed25519KeyPair(botSecret: string): { privateKey: KeyObject; publicKey: KeyObject } {
  const seed = deriveQqEd25519Seed(botSecret);
  const pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey);
  return { privateKey, publicKey };
}

/** Strictly validate `op = 13` challenge fields to prevent arbitrary-payload Ed25519 signing oracle abuse. */
export function isValidQqValidationChallenge(eventTs: string, plainToken: string): boolean {
  return /^\d{1,16}$/.test(eventTs) && /^[A-Za-z0-9._-]{1,128}$/.test(plainToken);
}

/**
 * Sign a QQ Bot webhook callback validation challenge (`op = 13`).
 * Message signed is UTF-8 `event_ts + plain_token`, returned as lowercase hex.
 */
export function signQqValidation(
  botSecret: string,
  eventTs: string,
  plainToken: string,
): { plain_token: string; signature: string } {
  const { privateKey } = ed25519KeyPair(botSecret);
  const message = Buffer.from(`${eventTs}${plainToken}`, "utf8");
  const signature = cryptoSign(null, message, privateKey).toString("hex");
  return { plain_token: plainToken, signature };
}

function decodeHexBytes(hex: string): Buffer | null {
  const clean = hex.trim();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) return null;
  return Buffer.from(clean, "hex");
}

/** Maximum accepted clock skew / age (in seconds) for `X-Signature-Timestamp`, aligned with 5m dedup TTL. */
export const QQ_WEBHOOK_MAX_TIMESTAMP_SKEW_SECONDS = 300;

/**
 * Verify that `X-Signature-Timestamp` (epoch seconds) falls within the accepted freshness window.
 */
export function isQqWebhookTimestampFresh(
  timestamp: string | null | undefined,
  nowMs = Date.now(),
  maxSkewSeconds = QQ_WEBHOOK_MAX_TIMESTAMP_SKEW_SECONDS,
): boolean {
  if (!timestamp) return false;
  const clean = timestamp.trim();
  if (!/^\d+$/.test(clean)) return false;
  const tsSec = Number(clean);
  if (!Number.isSafeInteger(tsSec)) return false;
  return Math.abs(nowMs / 1000 - tsSec) <= maxSkewSeconds;
}

/**
 * Verify an incoming QQ Bot webhook request's `X-Signature-Ed25519` header against
 * `X-Signature-Timestamp` + raw HTTP request body bytes.
 */
export function verifyQqWebhookSignature(
  botSecret: string,
  timestamp: string | null | undefined,
  rawBody: Uint8Array | string,
  signatureHex: string | null | undefined,
  options?: { nowMs?: number; maxSkewSeconds?: number },
): boolean {
  if (!botSecret || !timestamp || !signatureHex) return false;
  if (
    options?.maxSkewSeconds !== undefined &&
    !isQqWebhookTimestampFresh(timestamp, options.nowMs, options.maxSkewSeconds)
  ) {
    return false;
  }
  const sig = decodeHexBytes(signatureHex);
  // Tencent's official reference checks 64-byte signature length and top 3 bits of byte 63 == 0.
  if (!sig || sig.length !== 64 || (sig[63]! & 224) !== 0) return false;
  try {
    const { publicKey } = ed25519KeyPair(botSecret);
    const bodyBytes = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : Buffer.from(rawBody);
    const message = Buffer.concat([Buffer.from(timestamp, "utf8"), bodyBytes]);
    return cryptoVerify(null, message, publicKey, sig);
  } catch {
    return false;
  }
}
