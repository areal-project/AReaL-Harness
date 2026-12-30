# NSH 原生客户端

- **原生边界**：[原生入口](README.md)与 [ADR 0017](../../docs/adr/0017-one-protocol-one-ui.md) 界定原生能力；共享行为走 Host 协议与回执，不新增业务 IPC。
- **验证**：跑 `clients/nsh/scripts/smoke.sh` 与隔离 Host（CI 缺 `nsh` 默认失败，仅 `--manifest-only` 显式放行）。
- **票据与 `surfaceV2`**：仅隔离 runner 可读同用户 `0600` 票据文件，正式扩展必须拒绝；改 `surfaceV2` 另验[模式 A](../../docs/api/host.md#模式-a-独立管理页)父连接撤销与新文档绑定。
- **样式**：复用 `nsh.json` 语义类与 `ui-kit/`，跑 `npm --prefix clients/nsh run lint`。
