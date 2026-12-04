-- Replace single-string player_identities.display_name with a flat scoped JSON map (`names_json`),
-- e.g. {"default":"全局昵称","group:<groupOpenId>":"群名片","guild:<guildId>":"服务器昵称"},
-- so all context/scope names on an identity live flat at the same level.
ALTER TABLE player_identities ADD COLUMN names_json TEXT;
UPDATE player_identities
SET names_json = json_object('default', TRIM(display_name))
WHERE display_name IS NOT NULL AND TRIM(display_name) <> '' AND names_json IS NULL;
ALTER TABLE player_identities DROP COLUMN display_name;

-- Backfill existing front-desk cashier profiles with a special `cashier` identity so
-- dynamic `defaultName` resolution references their front-desk name uniformly without special cases.
INSERT OR IGNORE INTO player_identities (shop_id, player_id, provider, subject, created_at, names_json)
SELECT cp.shop_id, cp.player_id, 'cashier', cp.player_id, cp.created_at,
       CASE WHEN p.display_name IS NOT NULL AND TRIM(p.display_name) <> ''
            THEN json_object('default', TRIM(p.display_name))
            ELSE NULL END
FROM cashier_profiles cp
JOIN players p ON p.shop_id = cp.shop_id AND p.id = cp.player_id;

-- Preserve legacy `players.display_name` on an existing platform identity for players that still have
-- no scoped name yet (e.g. pre-0057 chat players whose identity display_name was never backfilled),
-- before dropping `players.display_name`.
UPDATE player_identities
SET names_json = (
  SELECT json_object('default', TRIM(p.display_name))
  FROM players p
  WHERE p.shop_id = player_identities.shop_id
    AND p.id = player_identities.player_id
)
WHERE provider NOT IN ('web-account', 'aime')
  AND names_json IS NULL
  AND EXISTS (
    SELECT 1
    FROM players p
    WHERE p.shop_id = player_identities.shop_id
      AND p.id = player_identities.player_id
      AND p.display_name IS NOT NULL
      AND TRIM(p.display_name) <> ''
      AND TRIM(p.display_name) <> p.id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM player_identities pi2
    WHERE pi2.shop_id = player_identities.shop_id
      AND pi2.player_id = player_identities.player_id
      AND pi2.provider NOT IN ('web-account', 'aime')
      AND pi2.names_json IS NOT NULL
      AND TRIM(pi2.names_json) <> ''
      AND TRIM(pi2.names_json) <> '{}'
  )
  AND player_identities.rowid = (
    SELECT pi3.rowid
    FROM player_identities pi3
    WHERE pi3.shop_id = player_identities.shop_id
      AND pi3.player_id = player_identities.player_id
      AND pi3.provider NOT IN ('web-account', 'aime')
    ORDER BY pi3.created_at ASC, pi3.rowid ASC
    LIMIT 1
  );

-- Drop the redundant static `players.display_name` column now that all names live on `player_identities.names_json`.
ALTER TABLE players DROP COLUMN display_name;

-- Atomic cross-isolate webhook event deduplication table for stateless bot adapters (e.g. QQ Official Bot).
CREATE TABLE IF NOT EXISTS bot_webhook_dedup (
  bot_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, event_key)
);

CREATE INDEX IF NOT EXISTS idx_bot_webhook_dedup_expires ON bot_webhook_dedup(bot_id, expires_at);
