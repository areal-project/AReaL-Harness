use areal_mode_a::Registration;
use nsh_core::prelude::*;

/// 每个管理窗持有一个实例。在创建 WebView 前注册，在关闭时撤销。
#[class]
#[derive(Default)]
pub struct ModeAWindow {
    registration: Option<Registration>,
    lease: Option<super::assets::Lease>,
}

#[class]
impl ModeAWindow {
    /// 创建未注册的窗口句柄。
    pub fn new() -> Self {
        Self::default()
    }

    /// 返回只供该 WebView 的 allowNavigation 使用的一次性标记。
    pub fn register(&mut self, policy_json: String) -> Result<String, String> {
        if self.registration.is_some() {
            return Err("Window already registered".into());
        }
        let registration = Registration::register(super::parse(&policy_json)?)?;
        let marker = registration.marker().to_owned();
        self.registration = Some(registration);
        Ok(marker)
    }

    /// 同一进程内始终返回相同端口，尚无视图时不发布文档。
    pub fn asset_port() -> Result<u32, String> {
        super::assets::port().map(u32::from)
    }

    /// 注册或 arm 在获取租约前失败时，若已无活跃租约则释放按需静态资源监听。
    pub fn release_idle_assets() {
        super::assets::release_if_idle();
    }

    /// 仅允许已完成 G1 注册的精确页面。
    pub fn arm(
        &mut self,
        connection: String,
        host: String,
        generation: String,
        origin: String,
    ) -> Result<bool, String> {
        let result = (|| -> Result<bool, String> {
            let url = self
                .registration
                .as_ref()
                .and_then(|r| r.url())
                .ok_or("registration_missing")?;
            let prefix = format!("http://127.0.0.1:{}", super::assets::port()?);
            let path = url
                .strip_prefix(&prefix)
                .filter(|p| p.starts_with('/'))
                .ok_or("asset_origin")?;
            self.lease = Some(super::auth::lease(
                &connection,
                &host,
                &generation,
                &origin,
                path.into(),
            )?);
            Ok(true)
        })();
        if result.is_err() {
            super::assets::release_if_idle();
        }
        result
    }

    /// 立即撤销，包括仍被旧引用持有的视图。
    pub fn revoke(&mut self) {
        self.lease = None;
        self.registration = None;
        super::assets::release_if_idle();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use areal_mode_a::Guard;
    use serde_json::json;

    fn bind(marker: &str) -> Guard {
        let mut guard = Guard::default();
        guard.bind([marker].into_iter(), true);
        guard
    }

    #[test]
    fn window_role_is_strict_and_main_id_is_rejected() {
        let mut window = ModeAWindow::new();
        assert!(window.register(json!({"windowInstanceId":"main","boundPort":8123,"surface":"tasks","windowRole":"main_slot"}).to_string()).is_err());
        assert!(window.register(json!({"windowInstanceId":"","boundPort":8123,"surface":"tasks","windowRole":"main_slot"}).to_string()).is_err());
        let mut policy = json!({"windowInstanceId":"e0e4b742-5e8d-4c6c-a243-2032c25107ac","boundPort":8123,"surface":"settings","windowRole":"main_slot"});
        assert!(window.register(policy.to_string()).is_err());
        policy["surface"] = json!("tasks");
        let marker = window.register(policy.to_string()).unwrap();
        let old = bind(&marker);
        assert!(old.allows("http://127.0.0.1:8123/tasks"));
        let mut other = ModeAWindow::new();
        policy["windowInstanceId"] = json!("7ae60bb3-ab7c-4c56-ae25-6cc5765a9706");
        assert!(other.register(policy.to_string()).is_err());
        window.revoke();
        window.revoke();
        assert!(!old.allows("http://127.0.0.1:8123/tasks"));
        let replacement = bind(&other.register(policy.to_string()).unwrap());
        drop(old);
        assert!(replacement.allows("http://127.0.0.1:8123/tasks"));
        drop(other);
        assert!(!replacement.allows("http://127.0.0.1:8123/tasks"));
        assert!(window.register(policy.to_string()).is_ok());
        assert!(ModeAWindow::new().register(json!({"windowInstanceId":"slot-2","boundPort":8123,"surface":"tasks","windowRole":"unknown"}).to_string()).is_err());
    }

    #[test]
    fn child_window_default_remains_compatible() {
        let mut window = ModeAWindow::new();
        assert!(
            window
                .register(
                    json!({"windowInstanceId":"child-1","boundPort":8123,"surface":"tasks"})
                        .to_string()
                )
                .is_ok()
        );
    }

    #[test]
    fn canonical_only_and_single_use() {
        let raw =
            json!({"windowInstanceId":"w1","boundPort":8123,"surface":"settings"}).to_string();
        let mut window = ModeAWindow::new();
        let marker = window.register(raw.clone()).unwrap();
        assert!(window.register(raw.clone()).is_err());
        assert!(ModeAWindow::new().register(raw.clone()).is_err());
        let url = "http://127.0.0.1:8123/settings";
        let mut view = bind(&marker);
        assert!(view.allows(url));
        assert!(!view.allows(&format!("{url}?hop=1")));
        assert!(!bind(&marker).allows(url));
        for denied in [
            "",
            "about:blank",
            "https://127.0.0.1:8123/settings",
            "http://localhost:8123/settings",
            "http://user@127.0.0.1:8123/settings",
            "http://127.0.0.1:8124/settings",
            "http://127.0.0.1:8123//settings",
            "http://127.0.0.1:8123/./settings",
            "http://127.0.0.1:8123/a/../settings",
            "http://127.0.0.1:8123/%2e%2e/settings",
            "http://127.0.0.1:8123/settings%2f",
            "http://127.0.0.1:8123/tasks",
            "http://127.0.0.1:8123/settings#x",
            "http://127.0.0.1:8123/settings?hop=1&hop=2",
        ] {
            assert!(!view.allows(denied), "{denied}");
        }
        window.revoke();
        let next = window.register(raw).unwrap();
        assert_ne!(marker, next);
        assert!(!view.allows(url));
        view.bind([next.as_str()].into_iter(), true);
        assert!(!view.allows(url));
        let replacement = bind(&next);
        assert!(replacement.allows(url));
        drop(window);
        assert!(!replacement.allows(url));
    }

    #[test]
    fn only_exact_trajectory_scope() {
        let mut w = ModeAWindow::new();
        let mut policy = json!({"windowInstanceId":"w2","boundPort":8100,"surface":"trajectory","projectId":"p"});
        assert!(w.register(policy.to_string()).is_err());
        policy["threadId"] = json!("a&threadId=b");
        assert!(w.register(policy.to_string()).is_err());
        policy["threadId"] = json!("t");
        let guard = bind(&w.register(policy.to_string()).unwrap());
        let url = "http://127.0.0.1:8100/trajectory?projectId=p&threadId=t";
        assert!(guard.allows(url));
        assert!(!guard.allows(&url.replace("=p", "=q")));
        assert!(!guard.allows(&url.replace("=t", "=u")));
        assert!(!guard.allows(&format!("{url}&threadId=t")));
        assert!(!guard.allows(&format!("{url}?hop=2")));
    }

    #[test]
    fn missing_late_or_persistent_binding_is_denied() {
        let url = "http://127.0.0.1:8123/tasks";
        let mut window = ModeAWindow::new();
        let marker = window
            .register(
                json!({"windowInstanceId":"w3","boundPort":8123,"surface":"tasks"}).to_string(),
            )
            .unwrap();
        for hosts in [[marker.as_str(), "evil.com"], ["evil.com", marker.as_str()]] {
            let mut mixed = Guard::default();
            mixed.bind(hosts.into_iter(), true);
            assert!(!mixed.allows(url));
        }
        let mut missing = bind("no-such-window.mode-a.invalid");
        let mut late = Guard::default();
        late.bind(std::iter::empty(), true);
        assert!(late.allows(url));
        let mut persistent = Guard::default();
        persistent.bind([marker.as_str()].into_iter(), false);
        for guard in [&mut missing, &mut late, &mut persistent] {
            guard.bind([marker.as_str()].into_iter(), true);
            assert!(!guard.allows(url));
        }
        let mut view = bind(&marker);
        assert!(view.allows(url));
        view.bind(std::iter::empty(), true);
        assert!(!view.allows(url));
    }
}
