**中文** | [English](SECURITY.en.md)

# 安全报告

项目处于开发阶段；支持边界见[功能清单](docs/features.md)。Runtime 沙箱不覆盖 Core、显式信任的插件 Host 或远程服务。

权限绕过、凭据泄露、沙箱逃逸或不可信输入执行问题，优先通过仓库 [GitHub Security 页](https://github.com/areal-project/AReaL-Harness/security)的私密报告入口提交。若未启用，可在 [issue](https://github.com/areal-project/AReaL-Harness/issues) 中仅请求私密联系渠道，不公开利用步骤、敏感日志或凭据。

报告包含提交、系统、最小复现、预期边界与实际影响。使用临时目录和合成数据，删除令牌、用户提示、私有代码及内部地址。普通缺陷使用 issue 模板。

尚无稳定版本维护周期或响应时限承诺。修复需按受影响平台验证权限、取消、持久化与资源清理。

## 中断恢复

[Core 重载历史](core/engine/src/store.rs)时，未确认的工具调用、子进程和钩子对应的执行结果必须保留为 `ToolOutcome::Unknown`，严禁自动重放。只有 Core 能判定未完成回合的终态。若进程或钩子的结果尚未确认，或工具调用（含其钩子和插件操作）的结果为 `ToolOutcome::Unknown`，Core 将回合标记为 `TurnStatus::Failed`。其余未完成回合标记为 `TurnStatus::Interrupted`。两种状态都不能证明副作用没有发生。

## Renderer 与本机访问

[共享 Renderer](clients/gui/packages/client/src/websocket.ts) 通过业务 WebSocket 连接本机 Host。[回环 HTTP](core/host/src/web_http.rs) 严格校验目标 `Host`，[WebSocket 升级与认证](core/host/src/loopback.rs) 校验 `Origin`、短期 `ticket` 和服务 `generation`。这些校验防止浏览器跨站请求伪造（CSRF）和 DNS 重绑定，不能因监听地址在本机而放宽。

按 [ADR 0017](docs/adr/0017-one-protocol-one-ui.md)，preload IPC 仅开放[已登记的原生系统能力](clients/gui/packages/workbench/client/desktop-contract/shell-capabilities.ts)。Renderer 严禁直接访问 Unix `control.sock`、Node 原语或明文凭据。

**威胁模型边界**　本机 IPC 不防御同一 UID 下已被攻陷的原生进程。禁止自制 IPC 载荷加密或另建客户端审计预写日志（WAL）。仍须保留控制套接字 `0600` 权限、路径与符号链接校验及上述回环防护。

## 子 Agent 权限

[委派](docs/design/multi-agent.md)在创建历史和首次模型请求前冻结最终权限，由 Runtime 执行 `scope.check`。[分析任务](docs/api/core.md#agent-tools)默认 `read-only`（`sharedReadOnly`）。仅当可信配置显式选择 `inherit` 且 Profile 允许时才使用 `sharedInherited`，仍受父 Runtime 权限上限和既有只读限制约束。能力不足就拒绝。越界授权须直接交由人决定，Agent 间传信不能代批，无法取得必要批准时不得执行。

## 凭据与发布

- 供应商 API Key 和订阅令牌以明文保存在 `~/.areal/host/host.db`。Unix 上目录权限为 `0700`，数据库及 WAL、SHM 文件为 `0600`。同一系统用户运行的进程仍可读取这些文件。请保护数据库、备份及旧凭据文件，不要上传到问题报告。
- macOS [钥匙串主密钥服务名](core/host/src/credential_io.rs)目前按规范化服务目录摘要生成，格式为 `org.areal.credential.v1.<digest(home)>`。统一 `master.key` 属于 [ADR 0018 S3b](docs/adr/0018-detached-host-and-unified-vault.md) 待决事项，当前未启用。
- [GUI 更新器](clients/gui/app/src/update/controller.cjs)设置 `allowDowngrade = false`。macOS 正式和 Beta GUI 均须 Developer ID 签名并公证。本机签名包可以不公证。macOS CLI 可用 Developer ID 签名，打包不执行 Apple 公证。CLI 的 Homebrew 同步校验归档摘要并拒绝 formula 降级。见[发布指南](docs/development/releasing.md)。
- 安全例外仅在对应检查现有的受控清单中登记。例如[公开卫生检查](scripts/check-public-hygiene.py)集中列出获准的测试密钥文件，禁止另设豁免入口。
