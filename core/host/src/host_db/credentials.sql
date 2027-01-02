-- The slot revision and operation receipts continue to refer to immutable entry IDs.
CREATE TABLE IF NOT EXISTS credentials (
    entry_id TEXT PRIMARY KEY,
    slot_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('provider_api_key','subscription_account','subscription_transport')),
    payload BLOB NOT NULL,
    updated_at_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS credentials_slot ON credentials(slot_id);

-- A failed import is retriable. Never fall back to a cold backup after revocation.
CREATE TABLE IF NOT EXISTS credential_migrations (
    entry_id TEXT PRIMARY KEY,
    slot_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','completed','discarded'))
) STRICT;
