use crate::wire;

// 在 Host 拥有任务状态和订阅之前，生产连接不得协商此能力。
const SWARM_V1_ENABLED: bool = false;

pub(super) const WRITES: &[&str] = &[
    "swarm.open",
    "swarm.update",
    "swarm.close",
    "swarm.member.spawn",
    "swarm.member.control",
    "swarm.member.send",
    "swarm.board.post",
];
const QUERIES: &[&str] = &["swarm.read", "swarm.board.list", "swarm.member.diff"];
const CONTROLS: &[&str] = &["swarm.subscribe", "swarm.unsubscribe"];

pub(super) fn reads() -> impl Iterator<Item = &'static str> {
    QUERIES.iter().chain(CONTROLS).copied()
}

pub(super) fn registered(method: &str) -> bool {
    WRITES.contains(&method) || reads().any(|m| m == method)
}

impl super::gateway_owner::Gateway {
    pub(super) fn negotiate_swarm(&self, offered: bool) -> bool {
        #[cfg(test)]
        if self.enable_swarm.get() {
            return offered;
        }
        SWARM_V1_ENABLED && offered
    }
}

// 只处理已登记的方法。权限检查先于解析业务参数、查找项目和写入日志。
pub(super) fn route(method: &str, negotiated: bool, can_write: bool) -> Option<anyhow::Error> {
    if !registered(method) {
        return None;
    }
    if WRITES.contains(&method) && !can_write {
        return Some(wire::error("FORBIDDEN", "Swarm write permission required"));
    }
    if !negotiated {
        return Some(wire::error(
            "CAPABILITY_UNAVAILABLE",
            "Swarm capability not negotiated",
        ));
    }
    Some(wire::error(
        "CAPABILITY_UNAVAILABLE",
        "Swarm service unavailable",
    ))
}
