//! 旧工作台文件使用来源别名。原生目录使用登记 ID，远程授权保留其各自的历史命名空间。
use super::*;

impl Plan {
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
        let worktree = rel.parent() == Some(Path::new("worktree-requests"))
            && rel.extension().is_some_and(|x| x == "json");
        if !worktree && rel != Path::new("projects.json") && rel != Path::new("library.json") {
            return Ok(false);
        }
        let original: Value = disk::read(src)?.context("workbench input missing")?;
        let mut v = original.clone();
        if worktree {
            self.project_fields(
                &mut v,
                &["projectId", "executionProjectId", "logicalProjectId"],
            )?;
        } else if rel == Path::new("projects.json") {
            for row in v.as_array_mut().context("invalid project catalog")? {
                self.project_fields(row, &["id", "logicalProjectId"])?;
            }
        } else {
            if let Some(rows) = v.get_mut("projects").and_then(Value::as_object_mut) {
                for (alias, value) in std::mem::take(rows) {
                    ensure!(
                        rows.insert(self.canonical(&alias)?, value).is_none(),
                        "conflicting library entries"
                    );
                }
            }
            if let Some(order) = v.get_mut("projectOrder").and_then(Value::as_array_mut) {
                for id in order {
                    if let Some(alias) = id.as_str() {
                        *id = json!(self.canonical(alias)?);
                    }
                }
            }
            if let Some(threads) = v.get_mut("threads").and_then(Value::as_object_mut) {
                for row in threads.values_mut() {
                    self.project_fields(
                        row,
                        &["projectId", "executionProjectId", "logicalProjectId"],
                    )?;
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
