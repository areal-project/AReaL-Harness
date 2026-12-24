# NSH 原生客户端

- [原生开发入口](README.md)与 [ADR 0017](../../docs/adr/0017-one-protocol-one-ui.md)界定原生能力。共享行为用 Host 协议和回执，禁止新增业务 IPC。
- 按[分层验证](../../.agents/skills/verify/SKILL.md#nsh)跑 Rust、强制 NSH 冒烟和隔离 Host。未带 `--require-nsh` 时缺少 CLI 也可能只查清单就成功，不能据此判定原生旅程通过。
- 仅隔离验证 runner 可读取同用户 `0600` 票据文件，正式扩展必须拒绝。改 `surfaceV2` 另验[模式 A](../../docs/api/host.md#模式-a-独立管理页)的父连接撤销和新文档绑定。
