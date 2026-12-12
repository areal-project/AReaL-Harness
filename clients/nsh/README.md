# AReaL Harness NSH（实验性探索目录）

本目录是 Stage 0–2 演进的 **macOS NSH 桌面探索工作区**（`longbridge/nsh` 0.9.0 / `24aaed6`），物理隔离于 `clients/gui/` 且不进入主干默认发布 CI 阻断。

## 本机非显性约束

- **独立工具链**：本目录的 `rust-toolchain.toml` 固定到双工作区实测版本 `1.100.0`（不推断上游最低版本），不影响主仓 `1.94.0` 锁定。
- **依赖源与版本对齐**：`ext/areal-nsh-native/Cargo.toml` 的 `nsh-core` 和 `verification/Cargo.toml` 的 `nsh-base`、`nsh-engine`、`nsh-testing` 必须与 `nsh` CLI 同源同版本，混用 crates.io 与 git rev 会产生双份 `nsh-core` 冲突。
- **macOS 窗口权限**：`nsh.json` 必须开启 `capabilities.application: true` 与 `capabilities.windows: true`，否则实窗启动直接报权限缺失。
- **macOS 首次运行**：本机多次在描述程序输出 JSON 前收到 SIGKILL。系统日志有 syspolicyd 的可执行文件评估，未找到对应崩溃报告。复制到新 inode、清除副本扩展属性和 ad hoc 签名仍复现，不能据此认定是 vnode 缓存或库验证。经授权对本次构建的本地辅助程序使用 Developer ID 签名并核验后可运行。若复现，检查 `codesign -dvv`、`codesign --verify --strict` 与系统日志，确认 Cargo 是否重新生成了文件。不要关闭系统保护或提交已签名的产物。

## 分层边界

- `app-shell/`：唯一组合根，装配传输适配与 Feature 入口。
- `ui-kit/`：对齐 `clients/gui/packages/ui/tokens.json` 的单一设计原语，禁止导入 Feature 或传输实现。
- `features/chat/`：首个垂直切片，消费 `timeline + readingState + editor + availableActions`，经 `areal-nsh-native` 委托纯 Rust 共享状态机 `clients/client-core`。
- `transports/`：普通 Host WebSocket 协议客户端（不注册 Electron 原生前端 `source`，不持有 Host 生命周期管道）。
- `ext/areal-nsh-native/`：独立 `[workspace]` nshm crate，桥接 `clients/client-core`。

## 本地验证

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

从本目录运行以下命令。`AREAL_TEST_BIN_DIR` 指向已构建、含配套 Runtime 和私有 shell 的 `areal` 产物目录。准备步骤使用 NSH 0.9.0、Rust 1.100.0 和 Node 22+。独立的 headless runner 加载 `nsh build` 产物及同版原生 `SessionBridge`。

```sh
nsh build . -o .nsh/live-app
nsh build verification/LiveProbe.tsx -o .nsh/live-probe
cargo build --locked --manifest-path verification/Cargo.toml
node verification/local-host-e2e.mjs "$AREAL_TEST_BIN_DIR/areal" \
  verification/target/debug/nsh-host-verification .nsh/live-app .nsh/live-probe
```

脚本在短临时目录启动 Host、Core 和本地流式模型。先用实际 App 打开种子历史，再在同一 Host 上丢弃测试提交的真实受理响应。它断言 `textAppend` 已合入 Rust 会话投影、原连接关闭后提交进入 UNKNOWN、第二条连接核对同一回执、模型只收到一次提交。退出时按原代际停止 Host，核对记录的进程已退出并删除临时目录。

## 0.9.0 兼容性样本

- 图标在隔离副本用 `nsh add github:huacnlee/nsh-icon` 得到 0.2.4（`d901a89aabfacfaa2391a3170579519ed855afe8`）。仓库根包只提供绘制组件。改用 `nsh add nsh-icon@0.2.4` 和 `nsh add nsh-icon-lucide@0.2.4`，锁定同一 crates.io 来源的两个校验和。Lucide → icon → nsh-core 0.9.0，权限不变。包含 Search 的样本经 CLI 构建和手动注册加载，实际发送按钮使用 Send。
- 在另一副本执行 `nsh add github:longbridge/nsh-longbridge`，清单新增 GitHub 依赖，锁文件解析到 0.1.0（`a1b62cce38f403fa4b6f5305f3e892d0e0472b12`）。其依赖要求 NSH 0.9、Rust 1.97，作为依赖时不应用上游工作区的 Git patch。样本 Button → nsh-base 0.9.0 和 nsh-core 0.9.0，`cargo tree -i nsh-core` 只有一份。CLI 构建和手动注册 `nsh_longbridge::__nsh_native_module()` 后 Headless 均加载成功。未验证主题完整性、实窗或签名包，保留 nsh/base。
- `verification/tests/markdown.rs` 用独立测试模块将增量 Document 直接传给 JS，回传 Rust 后逐步比较完整解析，覆盖中文、未闭合标记和替换。`tests/EditorProbe.tsx` 用 RichEditorPlugin.captureKeys 捕获 Enter，测试先键入字符取得编辑焦点。生产输入继续使用 Input 和 ComposerController 的组合输入保护。扩展单测仅编译检查 OpenDialog 的多路径、取消和错误类型，不弹窗、不增加 picker 权限。

## 验证入口

从仓库根准备同一提交的 Host，再运行全套无头验证。Rust 子命令检查两个锁文件、构建与测试、扩展 release 依赖与符号，并确认不存在 ui-probe 特性。它只覆盖扩展 rlib，无法证明正式应用包无监听端口。

```bash
.agents/scripts/with-ci-env.sh make build
export AREAL_TEST_BIN_DIR="$PWD/target/debug"
.agents/scripts/with-ci-env.sh bash clients/nsh/verification/verify.sh all
```

从 clients/nsh 单独运行官方窗口代理。先用 target 创建临时窗口。attach 只连接自己启动的离线会话，记录端口、服务 PID、主窗口 main，退出后关闭该会话。使用空闲端口，避免替换已有会话。

```bash
unset AREAL_NSH_TICKET_FILE
bash verification/verify.sh target
# 独立终端运行 nsh dev --host 127.0.0.1 --port "$PORT" .
bash verification/verify.sh attach "$PORT" "$DEV_PID"
bash verification/verify.sh media "$ABSOLUTE_WINDOW_MP4"
```

`tests/Window.test.tsx` 使用官方 id: 选择器，动态段为编码后的项目、会话、回合和条目键。sidebar.resize 对应 Widen，composer.stop 仅停止离线演示流，不代表 Host 支持取消。官方 accessibility、layout 和 viewStyle 提供角色、禁用状态、边界、裁切、背景和透明度。本机实测 target 和显式端口 attach 都能定位 8 个常驻节点并调整、恢复侧栏宽度。用系统 AX 单独按宿主 PID 核对时，7 个常驻节点的 AXIdentifier 一致，composer.input 的原生 AXTextArea 没有暴露标识符。0.9.0 将 textbox 交给原生编辑器，保留其焦点语义。代理不提供的 AXIdentifier、编辑焦点和选区记为 null。真实拼音、帧率与签名包隔离不能用无头断言代替。

媒体入口需要 ffprobe 和 GUI 的 pnpm 依赖，仅传入本次隔离窗口的连续录像。每次生成独立的 .nsh/video-*/media-manifest.json，调用 audit:video 时同时指定 R-FLOW-015、任务、输出目录和 --dry-run。离线 fallback 的 verified:false 只证明格式兼容，不上传或认定视觉验收通过。
