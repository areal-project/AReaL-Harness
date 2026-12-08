# AReaL Harness NSH（实验性探索目录）

本目录是 Stage 0–2 演进的 **macOS NSH 桌面探索工作区**（`longbridge/nsh` 0.8.1 / `98b97b1`），物理隔离于 `clients/gui/` 且不进入主干默认发布 CI 阻断。

## 本机非显性约束

- **独立工具链**：本目录的 `rust-toolchain.toml` 固定为 `channel = "stable"`（因 `nsh 0.8.1` 需 `rustc >= 1.97`），不影响主仓 `1.94.0` 锁定。
- **依赖源与版本对齐**：`ext/areal-nsh-native/Cargo.toml` 的 `nsh-core`/`nsh-base` 必须与 `nsh` CLI 同源同版本，混用 crates.io 与 git rev 会产生双份 `nsh-core` 冲突。
- **macOS 窗口权限**：`nsh.json` 必须开启 `capabilities.application: true` 与 `capabilities.windows: true`，否则实窗启动直接报权限缺失。
- **首次构建 `SIGKILL` 与输出过滤**：macOS arm64 首次覆写 `nsh-app-*` 辅助二进制时偶发 `SIGKILL`，复跑即可；在非交互终端请走 `bash scripts/smoke.sh` 剥离进度条刷屏。

## 分层边界

- `app-shell/`：唯一组合根，装配传输适配与 Feature 入口。
- `ui-kit/`：对齐 `clients/gui/packages/ui/tokens.json` 的单一设计原语，禁止导入 Feature 或传输实现。
- `features/chat/`：首个垂直切片，消费 `timeline + readingState + editor + availableActions`，经 `areal-nsh-native` 委托纯 Rust 共享状态机 `clients/client-core`。
- `transports/`：普通 Host WebSocket 协议客户端（不注册 Electron 原生前端 `source`，不持有 Host 生命周期管道）。
- `ext/areal-nsh-native/`：独立 `[workspace]` nshm crate，桥接 `clients/client-core`。

## 本地验证

> 注：本目录含独立 `rust-toolchain.toml`（`channel = "stable"`，因 `nsh 0.8.1` 依赖 `rustc >= 1.97`），不影响主仓 `1.94.0` 锁定。

```bash
# 一键校验 nsh.json 权限并静默过滤进度条执行 nsh check / nsh test
bash clients/nsh/scripts/smoke.sh --require-nsh
cd clients/nsh
# 真机 macOS 实窗交互与 1,500 轮 / 64 KiB 流式对比压测（离线压测台）
nsh dev .
# 一键拉起隔离 Host + 流式模拟模型并用真实票据连接 NSH 实窗（不碰 ~/.areal，退出自动清理）
node scripts/dev-with-isolated-host.mjs
```

## 本机 Host 模式

默认 `nsh dev .` 使用离线演示。连接运行中的 Host 时，由调用方设置 `AREAL_NSH_TICKET_FILE`，值为当前用户拥有的私有普通文件路径（权限 `0600`）。文件内容为 Host 为自身 HTTP loopback Origin 签发的完整票据 JSON，包含 `hostId`、`generation`、`origin`、`websocketUrl` 和 `ticket`。票据单次有效，Host 的有效期为 30 秒。签发方需在连接前写入新票据，重连前原子替换该文件。验证脚本演示了使用临时 P-256 密钥、`observe,submit` 授权和 `/host/auth/ticket` 签发票据的完整过程。

```sh
AREAL_NSH_TICKET_FILE="$ticket_file" nsh dev .
```

NSH 使用票据绑定的 `Origin` 升级连接，在 `hello` 帧发送票据并核对 Host 身份、代际和协商能力。侧栏消费 `shell.subscribe` 和 `shell.updated`。打开已有会话调用 `session.open`，`session.updated` 由 Rust `SessionClientCore` 校验身份和序号后应用。发送使用 `session.send`，带原订阅代际、配置修订号和独立的命令 UUID。丢失响应时在原会话点 **Check Receipt**，客户端按原项目和 UUID 调用 `command.read`，未决回执继续显示 UNKNOWN。

## 真实 Host 端到端验证

从本目录运行以下命令。`AREAL_TEST_BIN_DIR` 指向已构建、含配套 Runtime 和私有 shell 的 `areal` 产物目录。准备步骤使用 NSH 0.8.1、Rust stable 和 Node 22+。独立的 headless runner 加载 `nsh build` 产物及同版原生 `SessionBridge`。

```sh
nsh build . -o .nsh/live-app
nsh build verification/LiveProbe.tsx -o .nsh/live-probe
cargo build --locked --manifest-path verification/Cargo.toml --target-dir .nsh/verification-target
node verification/local-host-e2e.mjs "$AREAL_TEST_BIN_DIR/areal" \
  .nsh/verification-target/debug/nsh-host-verification .nsh/live-app .nsh/live-probe
```

脚本在短临时目录启动 Host、Core 和本地流式模型。先用实际 App 打开种子历史，再在同一 Host 上丢弃测试提交的真实受理响应。它断言 `textAppend` 已合入 Rust 会话投影、原连接关闭后提交进入 UNKNOWN、第二条连接核对同一回执、模型只收到一次提交。退出时按原代际停止 Host，核对记录的进程已退出并删除临时目录。
