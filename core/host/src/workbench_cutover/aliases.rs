//! 旧工作台文件使用来源别名。原生目录使用登记 ID，远程授权保留其各自的历史命名空间。
use super::*;

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Quarantine {
    pub(super) projects: BTreeSet<String>,
    pub(super) aliases: BTreeSet<String>,
}

impl Plan {
    pub(super) fn isolate_aliases(
        &mut self,
        registrations: &BTreeMap<String, ProjectRegistration>,
        explicit: &BTreeMap<String, String>,
    ) -> Result<()> {
        let Some(src) = &self.source else {
            return Ok(());
        };
        let mut names = explicit.clone();
        let q = &mut self.quarantine;
        for (id, r) in registrations {
            // 过渡：到 0.2.0 删。未绑定的 CLI 同名登记不属于来源别名空间。
            if let ProjectSource::Gui {
                profile,
                legacy_project_id: alias,
            } = &r.source
                && *profile == src.profile
                && let Some(other) = names.insert(id.clone(), alias.clone())
                && other != *alias
            {
                q.aliases.extend([other, alias.clone()]);
            }
        }
        let mut unique = BTreeSet::new();
        for alias in names.values() {
            if !unique.insert(alias) {
                q.aliases.insert(alias.clone());
            }
        }
        let mut children = BTreeMap::<String, Vec<String>>::new();
        let rows = disk::read::<Vec<Value>>(&src.root.join("projects.json"))?.unwrap_or_default();
        for row in rows {
            if let (Some(parent), Some(child)) =
                (row["logicalProjectId"].as_str(), row["id"].as_str())
            {
                children
                    .entry(parent.into())
                    .or_default()
                    .push(child.into());
            }
        }
        for path in disk::entries(&src.root.join("worktree-requests"))? {
            if path.extension().is_some_and(|x| x == "json") {
                let row: Value = disk::read(&path)?.context("missing worktree receipt")?;
                if let (Some(parent), Some(child)) = (
                    row["logicalProjectId"]
                        .as_str()
                        .or_else(|| row["projectId"].as_str()),
                    row["executionProjectId"].as_str(),
                ) {
                    children
                        .entry(parent.into())
                        .or_default()
                        .push(child.into());
                }
            }
        }
        let mut pending: Vec<_> = q.aliases.iter().cloned().collect();
        while let Some(alias) = pending.pop() {
            for child in children.remove(&alias).unwrap_or_default() {
                if q.aliases.insert(child.clone()) {
                    pending.push(child);
                }
            }
        }
        for (id, alias) in names {
            if q.aliases.contains(&alias) {
                q.projects.insert(id);
            }
        }
        Ok(())
    }

    // 技能目录与 resources.json 使用同一项目键。未知的历史范围保留原名，不能覆盖已迁移的范围。
    pub(super) fn skill_scope(&self, name: &str) -> Result<Option<String>> {
        if name == "user" {
            return Ok(Some(name.into()));
        }
        if self.quarantine.aliases.contains(name) {
            return Ok(None);
        }
        if let Some(route) = self
            .routes
            .iter()
            .find(|r| r.old_alias.as_deref() == Some(name))
        {
            return Ok(Some(route.opaque_key.clone()));
        }
        ensure!(
            !self.routes.iter().any(|r| r.opaque_key == name),
            "conflicting resource scope"
        );
        Ok(Some(name.into()))
    }

    fn canonical(&self, id: &str) -> Result<String> {
        let mut found = self
            .routes
            .iter()
            .filter(|r| r.old_alias.as_deref() == Some(id));
        let Some(r) = found.next() else {
            return Ok(id.to_owned());
        };
        ensure!(found.next().is_none(), "ambiguous alias {id}");
        Ok(r.new.project_id.clone())
    }
    fn thread_key(&self, key: &str) -> Result<Option<String>> {
        let Some((alias, rest)) = key.split_once(':') else {
            return Ok(Some(key.into()));
        };
        if self.quarantine.aliases.contains(alias) {
            return Ok(None);
        }
        Ok(Some(format!("{}:{rest}", self.canonical(alias)?)))
    }

    fn project_fields(&self, row: &mut Value, keys: &[&str]) -> Result<()> {
        for key in keys {
            if let Some(id) = row[*key].as_str() {
                row[*key] = json!(self.canonical(id)?);
            }
        }
        Ok(())
    }
    pub(super) fn projection(&mut self, src: &Path, dst: &Path) -> Result<bool> {
        let Some(source) = &self.source else {
            return Ok(false);
        };
        let Ok(rel) = src.strip_prefix(&source.root) else {
            return Ok(false);
        };
        let blocked = |name: &str| self.quarantine.aliases.contains(name);
        if rel.extension().is_some_and(|e| e == "json")
            && let Some(dir @ ("schedule-authors" | "workspace-authors" | "thread-owners")) =
                rel.parent().and_then(Path::to_str)
        {
            let mut row: Value = disk::read(src)?.context("missing owner")?;
            let stem = rel
                .file_stem()
                .and_then(|v| v.to_str())
                .context("invalid owner name")?;
            let alias = if dir == "thread-owners" {
                stem
            } else {
                row["projectId"].as_str().context("missing owner project")?
            };
            if blocked(alias) {
                return Ok(true);
            }
            let id = self.canonical(alias)?;
            let target = if dir == "workspace-authors" {
                // 目录索引按真实路径散列。独占家庭的 sessionId 必须和迁移后的预约令牌一致。
                if let Some(token) = row["sessionId"]
                    .as_str()
                    .filter(|s| s.starts_with("schedule:"))
                {
                    ensure!(
                        Path::new(alias).file_name().and_then(|s| s.to_str()) == Some(alias),
                        "invalid author alias"
                    );
                    let file = source
                        .root
                        .join("schedule-authors")
                        .join(format!("{alias}.json"));
                    let reservation = disk::read::<Value>(&file)?.unwrap_or_default();
                    let (kind, family) = if reservation.is_null() {
                        (
                            "request",
                            row["requestId"]
                                .as_str()
                                .context("missing author request")?,
                        )
                    } else {
                        ensure!(
                            reservation["projectId"] == alias && reservation["token"] == token,
                            "inconsistent schedule author"
                        );
                        (
                            reservation["family"]["kind"]
                                .as_str()
                                .context("missing family kind")?,
                            reservation["family"]["id"]
                                .as_str()
                                .context("missing family id")?,
                        )
                    };
                    ensure!(
                        crate::schedule_admission::reservation_token(alias, kind, family)? == token,
                        "invalid author token"
                    );
                    row["sessionId"] = json!(crate::schedule_admission::reservation_token(
                        &id, kind, family
                    )?);
                }
                dst.to_owned()
            } else {
                if dir == "schedule-authors" {
                    ensure!(stem == alias, "invalid reservation owner");
                    let kind = row["family"]["kind"]
                        .as_str()
                        .context("missing family kind")?;
                    let family = row["family"]["id"].as_str().context("missing family id")?;
                    ensure!(
                        row["token"]
                            == crate::schedule_admission::reservation_token(alias, kind, family)?,
                        "invalid reservation token"
                    );
                    row["token"] = json!(crate::schedule_admission::reservation_token(
                        &id, kind, family
                    )?);
                }
                dst.with_file_name(format!("{}.json", storage::digest(id.as_bytes())))
            };
            if dir != "thread-owners" {
                row["projectId"] = json!(id);
            }
            if disk::read::<Value>(&target)?.is_some_and(|existing| existing != row) {
                self.conflicts.insert(target.clone());
            }
            self.edit(target, Some(row), "catalog")?;
            return Ok(true);
        }
        if ["thread-owners", "task-owners"]
            .iter()
            .any(|dir| rel.parent() == Some(Path::new(dir)))
            && rel
                .file_stem()
                .and_then(|v| v.to_str())
                .is_some_and(blocked)
        {
            return Ok(true);
        }
        let worktree = rel.parent() == Some(Path::new("worktree-requests"))
            && rel.extension().is_some_and(|x| x == "json");
        if !worktree
            && rel != Path::new("resources.json")
            && rel != Path::new("projects.json")
            && rel != Path::new("library.json")
        {
            return Ok(false);
        }
        let original: Value = disk::read(src)?.context("workbench input missing")?;
        let mut v = original.clone();
        let depends = |v: &Value| {
            ["projectId", "logicalProjectId", "executionProjectId"]
                .iter()
                .any(|k| v[*k].as_str().is_some_and(blocked))
        };
        if rel == Path::new("resources.json") {
            if let Some(rows) = v.get_mut("skills").and_then(Value::as_object_mut) {
                for (name, row) in std::mem::take(rows) {
                    if let Some(scope) = self.skill_scope(&name)? {
                        ensure!(
                            rows.insert(scope, row).is_none(),
                            "conflicting skill settings"
                        );
                    }
                }
            }
        } else if worktree {
            if depends(&v) {
                return Ok(true);
            }
            self.project_fields(
                &mut v,
                &["projectId", "executionProjectId", "logicalProjectId"],
            )?;
        } else if rel == Path::new("projects.json") {
            v.as_array_mut()
                .context("invalid project catalog")?
                .retain(|row| !row["id"].as_str().is_some_and(blocked) && !depends(row));
            for row in v.as_array_mut().context("invalid project catalog")? {
                self.project_fields(row, &["id", "logicalProjectId"])?;
            }
        } else {
            if let Some(rows) = v.get_mut("projects").and_then(Value::as_object_mut) {
                for (alias, value) in std::mem::take(rows) {
                    if blocked(&alias) {
                        continue;
                    }
                    ensure!(
                        rows.insert(self.canonical(&alias)?, value).is_none(),
                        "conflicting library entries"
                    );
                }
            }
            if let Some(order) = v.get_mut("projectOrder").and_then(Value::as_array_mut) {
                order.retain(|id| !id.as_str().is_some_and(blocked));
                for id in order {
                    if let Some(alias) = id.as_str() {
                        *id = json!(self.canonical(alias)?);
                    }
                }
            }
            if let Some(threads) = v.get_mut("threads").and_then(Value::as_object_mut) {
                for (key, mut row) in std::mem::take(threads) {
                    let Some(key) = self.thread_key(&key)? else {
                        continue;
                    };
                    if depends(&row) {
                        continue;
                    }
                    self.project_fields(
                        &mut row,
                        &["projectId", "executionProjectId", "logicalProjectId"],
                    )?;
                    ensure!(
                        threads.insert(key, row).is_none(),
                        "conflicting thread entries"
                    );
                }
            }
            if let Some(order) = v
                .get_mut("sidebarThreadOrder")
                .and_then(Value::as_array_mut)
            {
                for key in std::mem::take(order) {
                    if let Some(key) =
                        self.thread_key(key.as_str().context("invalid thread order")?)?
                    {
                        order.push(json!(key));
                    }
                }
            }
        }
        if original == v {
            return Ok(false);
        }
        if let Some(existing) = disk::read::<Value>(dst)?
            && existing != v
        {
            self.conflicts.insert(dst.to_owned());
        }
        self.edit(dst.to_owned(), Some(v), "catalog")?;
        Ok(true)
    }
}
