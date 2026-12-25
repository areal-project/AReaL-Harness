# Core、Host 与 Runtime

适用：`core/`（Host、Core、Runtime、协议）、`schemas/`。

## 准备

- `make build`：产出 `target/debug/areal`、`areal-runtime` 等。冒烟和后台都依赖它。
- `pnpm --dir clients/gui install --frozen-lockfile`：准备 Host 契约与客户端测试依赖。
- Workspace `Cargo.toml` 位于仓库根目录，直接从根目录执行 `cargo`（不要传 `--manifest-path core/Cargo.toml`）。
- macOS 若 `TMPDIR` 过长导致构建缓存或测试 Unix socket 超过 `SUN_LEN`（104 字节），前缀 `TMPDIR=/tmp` 运行 `cargo`。

## 由小到大

1. 单元测试，改什么跑什么；多文件 Rust 改动先跑一次 `cargo check -p <crate> --tests` 排清签名与可见性，红绿迭代阶段先只跑单条精确用例（`-- --exact`），通过后再跑跨 crate 套件：
   - `cargo test -p areal-host --lib <名字片段>`
   - `cargo test -p areal-app-server --test <名字>`、`make test-core`、`make test-protocol`
   - 静态告警：`cargo clippy -p <crate> --tests -- -D warnings`
2. 协议生成物：`make host-protocol-fast`（或 `python3 scripts/generate-host-protocol.py --check`）。仅在改动 `schemas/areal-host-protocol-v1.json`、`desktop-contract` 或 Host wire 方法时必跑，无需在无关轮次重复执行。
3. 契约：`pnpm --dir clients/gui test:host-protocol-conformance`、`test:host-client`。
4. 真实进程冒烟（隔离 home，确定性模型）：
   - `node scripts/local-service-smoke.mjs`、`node scripts/shared-host-schedule-smoke.mjs`
   - `pnpm --dir clients/gui test:web-journeys`：隔离 Host/Core、网页配对、发送、原请求查询和 Host 停止。
   - `pnpm --dir clients/gui test:host-seed-copy`；需要真实数据形状时用 `seed-host-copy.mjs` 从 `~/.areal` 只读复制到临时目录。
5. 收尾：`cargo fmt -p <crate> -- --check`、`make check-changed`（显式 `CI_BASE`）。

## 写测试

- Bug 先写一条在旧代码上失败的测试，再修。放进已有测试文件里最接近的用例，先复用同文件已有协议夹具构造器，避免盲猜 JSON 字段。
- `#[cfg(test)]` 故障注入 hook 必须按目标路径或 ID 分键（如 `HashMap<PathBuf, ...>`），禁止进程级无键 `Mutex<Option<...>>` 单例在并行测试间互相抢占。
- 等事件、回执或子进程退出，不用 sleep 和超时轮询。
- 进程类问题（EOF、超时、重启退避）在 `core/host/src/schedule_connection.rs` 这类监督代码旁写测试，不放到冒烟里才发现。

## Linux 容器的限制（留给 Mac 本机）

- 以 root 运行时 `chmod 0o500` 拦不住写，Host 的写失败注入测试会失败。
- 需要锁定 `AREAL_CORE_BIN` 的用例、经 Relay 的一致性（要 Node ≥ 24.2）、`make verify-native`。

跑不了的按 `mac-acceptance` 清单写清命令、原因和已在当前环境证明的部分。
