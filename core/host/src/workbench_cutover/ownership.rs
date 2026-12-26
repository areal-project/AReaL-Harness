//! 只访问所有权证据。密文、主密钥及待确认写入的结果留给授权后的运行时。
use super::*;
use crate::vault::Slot;

fn rebind(v: &mut Value, old: &str, new: &str) -> bool {
    let mut changed = false;
    match v {
        Value::Object(map) => {
            for (k, v) in map {
                if k == "sourceId" && v == old {
                    *v = json!(new);
                    changed = true;
                } else {
                    changed |= rebind(v, old, new);
                }
            }
        }
        Value::Array(a) => {
            for x in a {
                changed |= rebind(x, old, new);
            }
        }
        _ => {}
    }
    changed
}
fn slot_path(dir: &Path, v: &Value) -> Result<PathBuf> {
    let slot: Slot = serde_json::from_value(v.clone())?;
    ensure!(slot.is_valid_identity(), "invalid slot");
    Ok(dir.join(format!(
        "{}.json",
        storage::digest(&serde_json::to_vec(&slot)?)
    )))
}
fn json_files(dir: &Path) -> Result<Vec<PathBuf>> {
    Ok(disk::entries(dir)?
        .into_iter()
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect())
}
impl Plan {
    fn relay(&mut self, s: &Source) -> Result<()> {
        let dir = self.home.join("host/local-relay");
        let data = dir.join("data");
        let done = dir.join("takeover-completed.json");
        let completed = disk::read::<Value>(&done)?;
        let saved = disk::read::<Value>(&dir.join("takeover.json"))?;
        if let Some(plan) = saved {
            ensure!(
                plan["source"]["sourceId"] == json!(s.id) && plan["destination"] == json!(data),
                "Relay owner changed"
            );
            if disk::directory(&data)?.is_some() {
                ensure!(
                    disk::read::<Value>(&data.join("takeover.json"))?.as_ref() == Some(&plan)
                        && disk::stamp(&data.join("relay.sqlite"))?.is_some(),
                    "invalid Relay destination"
                );
                ensure!(
                    completed.as_ref().is_none_or(|c| *c == plan),
                    "Relay marker mismatch"
                );
                self.inventory_path(&data)?;
                self.inventory_path(&dir.join("takeover.json"))?;
                self.edit(done, Some(plan), "relay")?;
                return Ok(());
            }
            bail!("incomplete Relay takeover");
        }
        ensure!(completed.is_none(), "missing Relay plan");
        if disk::directory(&data)?.is_some() {
            self.inventory_path(&data)?;
        }
        if disk::directory(&s.root.join("relay-service/local"))?.is_some() {
            self.blocked_deletion
                .insert(s.root.join("relay-service/local"));
        }
        Ok(())
    }
    pub(super) fn ownership(&mut self, s: &Source) -> Result<()> {
        self.relay(s)?;
        let Some(old) = s.id.as_deref() else {
            return Ok(());
        };
        let owner = self.host_owner_id.clone();
        let host = self.home.join("host");
        let slots = host.join("vault-slots");
        let mut retired = vec![];
        let mut materialized = BTreeSet::new();
        for path in json_files(&slots)? {
            let mut v: Value = disk::read(&path)?.context("missing slot")?;
            ensure!(
                slot_path(&slots, &v["slot"])? == path && v["revision"].is_u64(),
                "invalid slot metadata"
            );
            if v["slot"]["sourceId"] != old {
                continue;
            }
            rebind(&mut v, old, &owner);
            v["version"] = json!(2);
            let dest = slot_path(&slots, &v["slot"])?;
            ensure!(disk::stamp(&dest)?.is_none(), "existing canonical slot");
            materialized.insert(dest.clone());
            self.edit(dest, Some(v), "vault-slot")?;
            retired.push(path);
        }
        if let Some(record) = &s.record {
            let v: Value = disk::read(record)?.context("missing import")?;
            for rec in v["vaultReceipts"]
                .as_array()
                .context("invalid vault receipts")?
            {
                let mut rec = rec.clone();
                if rec["slot"]["kind"] == "remoteIdentity" {
                    if disk::stamp(&host.join("remote-state.json"))?.is_none() {
                        self.blocked_deletion
                            .insert(s.root.join("relay-service/local"));
                    }
                    continue;
                }
                if rec["slot"]["sourceId"] != old {
                    continue;
                }
                rebind(&mut rec, old, &owner);
                let id = rec["requestId"].as_str().context("missing receipt id")?;
                crate::wire::request_id(id)?;
                let op = host.join("vault-operations").join(format!("{id}.json"));
                if disk::stamp(&op)?.is_none() {
                    self.edit(op,Some(json!({"requestId":id,"state":rec["state"],"method":"gui.importSecret","result":rec,"slot":rec["slot"],"entryId":rec["entryId"],"revision":rec["revision"]})),"vault-receipt")?;
                }
                let dest = slot_path(&slots, &rec["slot"])?;
                if rec["state"] == "completed" && materialized.insert(dest.clone()) {
                    self.edit(dest,Some(json!({"version":2,"slot":rec["slot"],"revision":rec["revision"],"entryId":rec["entryId"],"receipt":null})),"vault-seed")?;
                }
            }
        }
        for name in [
            "vault-operations",
            "provider-setups",
            "subscription-operations",
            "remote-operations",
        ] {
            for path in json_files(&host.join(name))? {
                self.rewrite(path, old, name)?;
            }
        }
        for scope in disk::entries(&host.join("vault-resets"))? {
            for path in json_files(&scope)? {
                self.rewrite(path, old, "reset")?;
            }
        }
        let dir = host.join("subscription-owners");
        let path = dir.join(format!("{old}.json"));
        if let Some(mut owner_record) = disk::read::<Value>(&path)? {
            ensure!(
                owner_record["sourceId"] == old,
                "subscription owner mismatch"
            );
            rebind(&mut owner_record, old, &owner);
            self.edit(
                dir.join(format!("{owner}.json")),
                Some(owner_record),
                "subscription",
            )?;
            retired.push(path);
        }
        for name in [
            "remote-state.json",
            "remote-gateway.json",
            "remote-command-reference.json",
        ] {
            self.rewrite(host.join(name), old, "remote")?;
        }
        // 所有新槽、操作、订阅和设置已经按顺序同步，最后才撤下旧索引。
        for path in retired {
            self.edit(path, None, "retire-owner")?;
        }
        Ok(())
    }
    fn rewrite(&mut self, path: PathBuf, old: &str, category: &str) -> Result<()> {
        if let Some(mut v) = disk::read::<Value>(&path)? {
            if category.starts_with("remote")
                && let Some(id) = v["sourceId"].as_str()
            {
                ensure!(id == old, "remote owner mismatch");
            }
            let mut changed = false;
            if category.starts_with("remote") && !self.quarantine.aliases.is_empty() {
                for root in ["", "/settings", "/config", "/gateway", "/gateway/config"] {
                    if let Some(root) = v.pointer_mut(root) {
                        for (list, scope) in
                            [("deviceGrants", "projectIds"), ("devices", "projects")]
                        {
                            if let Some(grants) = root.get_mut(list).and_then(Value::as_array_mut) {
                                for grant in grants {
                                    if let Some(ids) =
                                        grant.get_mut(scope).and_then(Value::as_array_mut)
                                    {
                                        let n = ids.len();
                                        ids.retain(|id| {
                                            !id.as_str().is_some_and(|a| {
                                                self.quarantine.aliases.contains(a)
                                            })
                                        });
                                        changed |= n != ids.len();
                                    }
                                }
                            }
                        }
                        if let Some(ids) = root
                            .get_mut("allowedProjects")
                            .and_then(Value::as_array_mut)
                        {
                            let n = ids.len();
                            ids.retain(|id| {
                                !id.as_str()
                                    .is_some_and(|a| self.quarantine.aliases.contains(a))
                            });
                            changed |= n != ids.len();
                        }
                    }
                }
            }
            if rebind(&mut v, old, &self.host_owner_id) || changed {
                self.edit(path, Some(v), category)?;
            }
        }
        Ok(())
    }
}
