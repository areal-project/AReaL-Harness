**中文** | [English](guardrails.en.md)

# 规则与强制检查对照表

维护规则时，凡重复出错且当前无自动拦截的条目，应优先在架构、类型、lint 或测试层补齐门禁，再更新下表。通用开发指引见 [AGENTS.md](../../AGENTS.md)，审查判断标准见 [REVIEW.md](../../REVIEW.md)。

| 规则 | 强制检查（本地与 CI 统一命令） |
| --- | --- |
| 公开仓卫生（无内部术语、本机路径、高置信密钥） | `make check-public-hygiene`（`pre-commit` / CI） |
| 层级依赖边界、纯 Rust `areal-client-core` 零 OS/IO 隔离（含 `std` 别名链与 Clippy 禁用）与 Renderer 禁止直连桌面桥接 | `scripts/check-architecture.py`、`clients/client-core/clippy.toml`、`vp check` `areal/no-renderer-desktop-bridge`（`pre-commit` / `pre-push` / CI） |
| Host 协议 schema（含 `ConversationItemPatch` 互斥 `oneOf`）、生成物与桌面契约同步 | `make host-protocol-fast` / `make host-protocol-static`（`pre-commit` / CI） |
| Rust 异步状态机不超过 64 KiB（防 Linux 2 MiB debug 栈溢出） | `Cargo.toml` + `clippy.toml` `clippy::large_futures`（`make lint` / `pre-push` / CI `rust-lint`） |
| Rust 禁止跨 `.await` 持有 `std` 锁或 `RefCell` 借用 | `Cargo.toml` `clippy::await_holding_lock` / `await_holding_refcell_ref`（`make lint` / `pre-push` / CI `rust-lint`） |
| `core/host` 异步路径禁止新增同步 Vault/Subscription 读取 | `scripts/tests/test_sync_vault_in_async.py`（`make script-test` / CI） |
| Rust 测试故障注入 hook 必须按路径或 ID 分键 | `scripts/tests/test_rust_test_hooks.py`（`make script-test` / CI） |
| React Hooks 不可放在早返回或条件分支后 | `clients/gui/vite.config.mts` `react/rules-of-hooks`（`vp check` / `pre-commit` / CI `gui-check`） |
| 禁止改写 `@areal/ui` 外观、原生 `title`、`transition-all`、裸 `ResizeObserver`、静默吞 IDB 事务中止、函数式 `*ErrorBoundary` 空壳、无原因禁用 lint | `clients/gui/vite.config.mts` `areal/no-restyle`、`areal/no-functional-error-boundary` 等规则（`vp check` / `pre-commit` / CI `gui-check`） |
| 验收脚本禁止 monkey-patch 传输原型、`async` `waitForFunction`、直接导入 `vite`/`vite-plus` `createServer` 与向 Vite `optimizeDeps` 抓取 `package.json` `exports` | `clients/gui/vite.config.mts` `areal/no-smoke-transport-patch`、`areal/no-async-wait-for-function`、`areal/no-direct-vite-smoke-server`、`areal/no-smoke-exports-scrape`（`vp check` / `pre-commit` / CI `gui-check`） |
| 冻结 `renderer/src/workbench.css` 严格只删不增（总行数与 diff 新增行双阻断） | `clients/gui/scripts/gui-health.mjs` + `clients/gui/scripts/gui-health.test.mjs`（`ci-gui-health` / CI） |
| Host 错误码必须登记用户文案，原始错误仅经 `errorCopy.ts` 进详情（例外须写 `raw-error-ok: <原因>`） | `clients/gui/scripts/ui-honesty-lint.mjs` + `clients/gui/scripts/ui-honesty-lint.test.mjs`（`ci-gui-health` / CI） |
| 界面文案长度预算、双语词条覆盖与 `.mjs`/`.cjs` 测试边界 | `clients/gui/scripts/copy-budget.mjs`、`clients/gui/scripts/verify-i18n.mjs`、`clients/gui/scripts/check-test-module-boundary.mts`（`ci-gui-health` / `verify:ci` / CI） |
| `legacy`/`compat` 过渡代码标注删除版本且不超期；脚本/文档/workflow 引用一致 | `make check-transitional`、`make check-refs`、`scripts/check-docs.py`、`make workflow-lint`（`pre-push` / CI） |
| Host UUID 跨语言解析一致（Rust `uuid` 与 GUI 共享契约向量） | `schemas/host-uuid-contract-vectors.json` + `core/host/tests/uuid_contract_vectors.rs` + `clients/gui/renderer/src/host-uuid.test.ts` |
| Rust 与 TS 共享会话补丁、壳层增量、订阅新鲜度与命令回执准入语义 | `schemas/client-state-contract-vectors.json` · `cargo test -p areal-client-core --test client_state_contract_vectors` · `pnpm --dir clients/gui run test:unit` |
| Host↔Desktop 生命周期回执结算与私有文件有界非阻塞读取一致 | `schemas/host-lifecycle-contract-vectors.json` + `core/host/tests/lifecycle_contract_vectors.rs` + `clients/gui/scripts/desktop-owner.test.cjs` |
| 发审前按改动面一键快检（卫生、格式、clippy、GUI 静态/文案/诚实度/i18n/设计系统增量/术语拼写、NSH 清单/冒烟与文档） | `make pre-review`（`scripts/pre-review.py`、`clients/nsh/scripts/smoke.sh`） |
| 脚本只清理归属 PID，测试数据目录与真实安装隔离 | `make check-fault-isolation-gates` 静态拦截 `scripts/` 和 `clients/gui/scripts/` 中的 `pkill`、`killall`、`ps \| grep \| kill` 调用，以及向 `~/.areal` 或 `~/Library/Application Support/AReaL Harness GUI` 写入、删除或链接的操作。允许从真实目录只读复制。PID 归属和运行时路径仍须行为测试与审查。 |
| 准入回执/UNKNOWN 结算、跨实例账本恢复、多步手势起始身份绑定 | 行为测试 + 审查判断（[REVIEW.md](../../REVIEW.md)） |
