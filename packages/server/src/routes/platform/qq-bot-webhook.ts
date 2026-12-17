/**
 * QQ Official Bot Webhook route (`/integration/qq-bot/:botPublicId`).
 *
 * Mounted outside `/api/v1/*` so Tencent's exact JSON response contracts
 * (`{ plain_token, signature }` for op=13 and `{ op: 12 }` for op=0) are
 * returned verbatim without the `/api/v1` `{ data }` envelope.
 */
import { Hono } from "hono";
import type { AppBindings } from "../../bindings.js";
import { logger } from "../../log.js";
import {
  QQ_WEBHOOK_MAX_TIMESTAMP_SKEW_SECONDS,
  handleQqWebhookDispatch,
  isValidQqValidationChallenge,
  loadQqOfficialBotByPublicId,
  signQqValidation,
  verifyQqWebhookSignature,
  type QqWebhookPayload,
} from "../../resources/qq-bot/index.js";

const log = logger("qq-bot");

export const qqBotWebhookRouter = new Hono<AppBindings>();

qqBotWebhookRouter.post("/:botPublicId", async (c) => {
  const botPublicId = c.req.param("botPublicId");
  if (!botPublicId) return c.json({ error: "missing bot id" }, 400);

  const loaded = await loadQqOfficialBotByPublicId(c.env.DB, botPublicId, c.env.URL_ENCRYPTION_KEY);
  if (!loaded) return c.json({ error: "bot not found" }, 404);

  const headerAppId = c.req.header("x-bot-appid")?.trim();
  if (headerAppId && headerAppId !== loaded.qqOfficial.appId) {
    return c.json({ error: "appid mismatch" }, 403);
  }

  const rawBody = new Uint8Array(await c.req.arrayBuffer());
  const sigHeader = c.req.header("x-signature-ed25519");
  const tsHeader = c.req.header("x-signature-timestamp");

  let payload: QqWebhookPayload;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(rawBody)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "invalid json" }, 400);
    }
    payload = parsed as QqWebhookPayload;
  } catch {
    return c.json({ error: "invalid json" }, 400);
  }

  // OpCode 13: Callback URL validation challenge from QQ Open Platform.
  if (payload.op === 13) {
    // If signature headers are present on op=13, verify them as well.
    if (sigHeader || tsHeader) {
      if (
        !verifyQqWebhookSignature(loaded.clientSecret, tsHeader, rawBody, sigHeader, {
          maxSkewSeconds: QQ_WEBHOOK_MAX_TIMESTAMP_SKEW_SECONDS,
        })
      ) {
        log.warn("QQ Bot op=13 validation signature failed", {
          event: "qq_bot_validation_sig_failed",
          botPublicId,
        });
        return c.json({ error: "invalid signature" }, 401);
      }
    }
    const plainToken = typeof payload.d?.plain_token === "string" ? payload.d.plain_token : "";
    const eventTs = typeof payload.d?.event_ts === "string" ? payload.d.event_ts : "";
    if (!isValidQqValidationChallenge(eventTs, plainToken)) {
      log.warn("QQ Bot op=13 invalid validation challenge", {
        event: "qq_bot_validation_invalid",
        botPublicId,
      });
      return c.json({ error: "invalid validation payload" }, 400);
    }
    log.info("QQ Bot op=13 validation succeeded", {
      event: "qq_bot_validation_ok",
      botPublicId,
    });
    return c.json(signQqValidation(loaded.clientSecret, eventTs, plainToken));
  }

  // All non-validation webhook requests MUST pass Ed25519 signature verification.
  if (
    !verifyQqWebhookSignature(loaded.clientSecret, tsHeader, rawBody, sigHeader, {
      maxSkewSeconds: QQ_WEBHOOK_MAX_TIMESTAMP_SKEW_SECONDS,
    })
  ) {
    log.warn("QQ Bot webhook signature verification failed", {
      event: "qq_bot_sig_failed",
      botPublicId,
      op: payload.op,
      t: payload.t,
    });
    return c.json({ error: "invalid signature" }, 401);
  }

  // OpCode 0: Event dispatch -> acknowledge with OpCode 12 (HTTP Callback ACK).
  if (payload.op === 0) {
    log.info("QQ Bot webhook dispatch received", {
      event: "qq_bot_dispatch_received",
      botPublicId,
      t: payload.t,
      eventId: payload.id,
    });
    let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
    try {
      const ctx = c.executionCtx;
      waitUntil = (promise) => ctx.waitUntil(promise);
    } catch {
      // Local Bun server and tests do not provide `executionCtx`.
    }

    const work = handleQqWebhookDispatch({
      env: c.env,
      loaded,
      payload,
      waitUntil,
    }).catch((error) => {
      log.error("unhandled error in QQ Bot webhook dispatch", {
        event: "qq_bot_dispatch_failed",
        botId: loaded.bot.id,
        shopId: loaded.shopId,
        error,
      });
    });

    if (waitUntil) {
      waitUntil(work);
    } else {
      await work;
    }

    return c.json({ op: 12 });
  }

  return c.json({ op: 12 });
});
