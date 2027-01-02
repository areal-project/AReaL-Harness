//! Keep receipts immutable. Only provider and subscription payloads move here.
//! Remote pairing and Cloud identity retain their own storage policy.
use super::*;
use rusqlite::{Connection, OptionalExtension, params};

impl Slot {
    pub(super) fn credential_kind(&self) -> Option<&'static str> {
        match self {
            Self::ProviderCredential { .. } => Some("provider_api_key"),
            Self::SubscriptionAccount { .. } => Some("subscription_account"),
            Self::SubscriptionTransport { .. } => Some("subscription_transport"),
            Self::RemoteIdentity | Self::CloudAccount { .. } => None,
        }
    }

    pub(super) fn database_id(&self) -> Result<String> {
        Ok(storage::digest(&serde_json::to_vec(self)?))
    }
}

pub(super) fn insert(
    db: &Connection,
    entry: &str,
    slot: &str,
    kind: &str,
    value: &Value,
) -> Result<()> {
    wire::request_id(entry)?;
    db.execute(
        "INSERT INTO credentials(entry_id,slot_id,kind,payload,updated_at_ms) VALUES (?,?,?,?,?)",
        params![
            entry,
            slot,
            kind,
            serde_json::to_vec(value)?,
            chrono::Utc::now().timestamp_millis()
        ],
    )?;
    ensure!(
        read(db, entry)?.as_ref() == Some(value),
        "credential read-back failed"
    );
    Ok(())
}

pub(super) fn read(db: &Connection, entry: &str) -> Result<Option<Value>> {
    wire::request_id(entry)?;
    let payload: Option<Vec<u8>> = db
        .query_row(
            "SELECT payload FROM credentials WHERE entry_id=?",
            [entry],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(payload) = payload {
        return serde_json::from_slice(&payload)
            .map(Some)
            .map_err(|_| error("envelopeCorrupted", "invalid stored credential"));
    }
    let pending: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM credential_migrations WHERE entry_id=? AND status='pending')",
        [entry],
        |r| r.get(0),
    )?;
    ensure!(
        !pending,
        error(
            "storageAuthorizationRequired",
            "unlock previous credential storage to finish importing"
        )
    );
    Ok(None)
}

impl Vault {
    pub(super) fn sqlite_credentials(&self) -> bool {
        #[cfg(test)]
        {
            !self.isolated_files
        }
        #[cfg(not(test))]
        {
            true
        }
    }

    pub(super) fn credential_db(&self) -> Result<Connection> {
        crate::host_db::open(&self.home.join("host"))
            .map_err(|_| error("storageLocked", "cannot open credential database"))
    }

    pub(super) fn read_slot(&self, slot: &Slot, entry: &str) -> Result<Option<Value>> {
        if slot.credential_kind().is_none() {
            return self.read(entry);
        }
        self.read_credential(entry, self.interaction_allowed)
    }

    pub(crate) fn read_credential(&self, entry: &str, interactive: bool) -> Result<Option<Value>> {
        self.idle()?;
        if !self.sqlite_credentials() {
            return if interactive {
                self.read(entry)
            } else {
                self.read_without_interaction(entry)
            };
        }
        read(&self.credential_db()?, entry)
    }

    pub(super) fn write_slot(&self, slot: &Slot, entry: &str, value: &Value) -> Result<()> {
        match slot.credential_kind() {
            Some(kind) => self.write_credential(entry, &slot.database_id()?, kind, value),
            None => self.write(entry, value),
        }
    }

    pub(crate) fn write_setup(&self, entry: &str, value: &Value) -> Result<()> {
        self.write_credential(entry, entry, "provider_api_key", value)
    }

    fn write_credential(&self, entry: &str, slot: &str, kind: &str, value: &Value) -> Result<()> {
        if !self.sqlite_credentials() {
            return self.write(entry, value);
        }
        self.idle()?;
        let mut db = self.credential_db()?;
        let tx = db.transaction()?;
        insert(&tx, entry, slot, kind, value)?;
        tx.execute(
            "UPDATE credential_migrations SET status='discarded' WHERE slot_id=? AND status='pending'",
            [slot],
        )?;
        tx.commit()?;
        Ok(())
    }
}
