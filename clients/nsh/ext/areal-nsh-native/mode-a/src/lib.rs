//! 原生扩展和 AppKit 后端共享同一份注册表。标记只索引已登记的策略，不携带授权参数。
use std::{
    collections::HashMap,
    num::NonZeroU16,
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    window_instance_id: String,
    bound_port: NonZeroU16,
    surface: String,
    #[serde(default)]
    window_role: WindowRole,
    project_id: Option<String>,
    thread_id: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum WindowRole {
    #[default]
    ChildWindow,
    MainSlot,
}

fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}

fn instance_uuid(value: &str) -> bool {
    value.len() == 36
        && value != "00000000-0000-0000-0000-000000000000"
        && value.bytes().enumerate().all(|(index, b)| match index {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

struct Entry {
    role: WindowRole,
    window: String,
    url: String,
    claimed: bool,
}

static WINDOWS: LazyLock<Mutex<HashMap<String, Entry>>> = LazyLock::new(Default::default);
const SUFFIX: &str = ".mode-a.invalid";

pub struct Registration(String);

impl Registration {
    pub fn register(policy: Policy) -> Result<Self, String> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let Policy {
            window_instance_id,
            bound_port,
            surface,
            window_role,
            project_id,
            thread_id,
        } = policy;
        if !identifier(&window_instance_id) || window_instance_id == "main" {
            return Err("Invalid window instance".into());
        }
        if window_role == WindowRole::MainSlot
            && (surface == "settings" || !instance_uuid(&window_instance_id))
        {
            return Err("Invalid main slot policy".into());
        }
        let query = match (surface.as_str(), project_id, thread_id) {
            ("settings" | "tasks" | "bots", None, None) => String::new(),
            ("trajectory", Some(p), Some(t)) if identifier(&p) && identifier(&t) => {
                format!("?projectId={p}&threadId={t}")
            }
            _ => return Err("Invalid Mode A surface or scope".into()),
        };
        let mut windows = WINDOWS.lock().map_err(|_| "Registry unavailable")?;
        if window_role == WindowRole::MainSlot
            && windows.values().any(|e| e.role == WindowRole::MainSlot)
        {
            return Err("Main slot already registered".into());
        }
        if windows.values().any(|e| e.window == window_instance_id) {
            return Err("Duplicate window instance".into());
        }
        let marker = format!("{}{SUFFIX}", NEXT.fetch_add(1, Ordering::Relaxed));
        windows.insert(
            marker.clone(),
            Entry {
                role: window_role,
                window: window_instance_id,
                url: format!("http://127.0.0.1:{bound_port}/{surface}{query}"),
                claimed: false,
            },
        );
        Ok(Self(marker))
    }

    pub fn url(&self) -> Option<String> {
        WINDOWS.lock().ok()?.get(&self.0).map(|e| e.url.clone())
    }

    pub fn marker(&self) -> &str {
        &self.0
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Ok(mut windows) = WINDOWS.lock() {
            windows.remove(&self.0);
        }
    }
}

// 一个标记只能被一张非持久视图认领。首次缺失、重复、晚到的绑定永久拒绝。
#[derive(Default)]
pub enum Guard {
    #[default]
    Pending,
    Ordinary,
    Denied,
    Bound(String),
}

impl Guard {
    pub fn bind<'a>(&mut self, mut hosts: impl Iterator<Item = &'a str>, incognito: bool) {
        let first = hosts.next();
        let marker = first.filter(|s| s.ends_with(SUFFIX));
        let extra = if marker.is_some() {
            hosts.next().is_some()
        } else {
            hosts.any(|s| s.ends_with(SUFFIX))
        };
        match &*self {
            Self::Pending if marker.is_none() && !extra => {
                *self = Self::Ordinary;
                return;
            }
            Self::Pending => {}
            Self::Ordinary if marker.is_none() && !extra => return,
            Self::Bound(id) if marker == Some(id) && !extra && incognito => return,
            _ => {
                *self = Self::Denied;
                return;
            }
        }
        *self = Self::Denied;
        if incognito
            && !extra
            && let Some(marker) = marker
            && let Ok(mut windows) = WINDOWS.lock()
            && let Some(entry) = windows.get_mut(marker)
            && !entry.claimed
        {
            entry.claimed = true;
            *self = Self::Bound(marker.into());
        }
    }

    pub fn allows(&self, url: &str) -> bool {
        let Self::Bound(marker) = self else {
            return matches!(self, Self::Ordinary);
        };
        let Ok(windows) = WINDOWS.lock() else {
            return false;
        };
        let Some(entry) = windows.get(marker) else {
            return false;
        };
        // 逐字比较，避免 URL 解析器先折叠路径、别名、端口或重复参数。
        url == entry.url
    }
}

// 主槽的 WebView 可能先于 JS 句柄销毁。只按旧标记释放，迟到的撤销不影响下一次进入。
impl Drop for Guard {
    fn drop(&mut self) {
        if let Self::Bound(marker) = self
            && let Ok(mut windows) = WINDOWS.lock()
            && windows
                .get(marker)
                .is_some_and(|entry| entry.role == WindowRole::MainSlot)
        {
            windows.remove(marker);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn role_defaults_to_child_and_rejects_unknown_fields_and_roles() {
        let mut raw =
            json!({"windowInstanceId":"settings-window","surface":"settings","boundPort":8123});
        let policy: Policy = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(policy.window_role, WindowRole::ChildWindow);
        raw["windowRole"] = json!("child_window");
        let _child = Registration::register(serde_json::from_value(raw.clone()).unwrap()).unwrap();
        raw["windowRole"] = json!("main");
        assert!(serde_json::from_value::<Policy>(raw.clone()).is_err());
        raw["windowRole"] = json!("child_window");
        raw["extra"] = json!(true);
        assert!(serde_json::from_value::<Policy>(raw).is_err());
    }

    #[test]
    fn main_slot_is_exclusive_and_releases_once_on_unmount_or_revoke() {
        let first = "e0e4b742-5e8d-4c6c-a243-2032c25107ac";
        let second = "7ae60bb3-ab7c-4c56-ae25-6cc5765a9706";
        let register = |id: &str, surface: &str| {
            Registration::register(serde_json::from_value(json!({"windowInstanceId":id,"surface":surface,"boundPort":8123,"windowRole":"main_slot"})).unwrap())
        };
        for invalid in ["main", "", "slot-1", "00000000-0000-0000-0000-000000000000"] {
            assert!(register(invalid, "tasks").is_err());
        }
        assert!(register(first, "settings").is_err());
        let old = register(first, "tasks").unwrap();
        let mut guard = Guard::default();
        guard.bind([old.marker()].into_iter(), true);
        assert!(guard.allows("http://127.0.0.1:8123/tasks"));
        assert!(!guard.allows("http://127.0.0.1:8124/tasks"));
        assert!(!guard.allows("http://127.0.0.1:8123/bots"));
        assert!(register(second, "bots").is_err());
        drop(guard);
        let next = register(second, "bots").unwrap();
        drop(old);
        assert!(register(first, "tasks").is_err());
        let mut bound = Guard::default();
        bound.bind([next.marker()].into_iter(), true);
        assert!(bound.allows("http://127.0.0.1:8123/bots"));
        drop(next);
        assert!(!bound.allows("http://127.0.0.1:8123/bots"));
        let _replacement = register(first, "tasks").unwrap();
        drop(bound);
        assert!(register(second, "bots").is_err());
    }
}
