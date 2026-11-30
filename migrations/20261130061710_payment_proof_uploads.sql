CREATE TABLE IF NOT EXISTS payment_proof_uploads (shop_id TEXT NOT NULL, player_id TEXT NOT NULL, key TEXT NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(shop_id,player_id,key,part));
CREATE INDEX IF NOT EXISTS payment_proof_uploads_created ON payment_proof_uploads(created_at);
