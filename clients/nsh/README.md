# AReaL Harness NSH（实验性探索目录）

本目录是 Stage 0–2 演进的 **macOS NSH 桌面探索工作区**（`longbridge/nsh` 0.8.1 / `98b97b1`），物理隔离于 `clients/gui/` 且不进入主干默认发布 CI 阻断。

## 分层边界

- `app-shell/`：唯一组合根，装配传输适配与 Feature 入口。
- `ui-kit/`：对齐 `clients/gui/packages/ui/tokens.json` 的单一设计原语，禁止导入 Feature 或传输实现。
- `features/chat/`：首个垂直切片，消费 `timeline + readingState + editor + availableActions`，经 `areal-nsh-native` 委托纯 Rust 共享状态机 `clients/client-core`。
- `transports/`：普通 Host WebSocket 协议客户端（不注册 Electron 原生前端 `source`，不持有 Host 生命周期管道）。
- `ext/areal-nsh-native/`：独立 `[workspace]` nshm crate，桥接 `clients/client-core`。

## 本地验证

> 注：本目录含独立 `rust-toolchain.toml`（`channel = "stable"`，因 `nsh 0.8.1` 依赖 `rustc >= 1.97`），不影响主仓 `1.94.0` 锁定。

```bash
cd clients/nsh
nsh check .
nsh test .
# 真机 macOS 实窗交互验收（热重载）
nsh dev .
```
