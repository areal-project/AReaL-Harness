# AReaL Harness NSH（实验性探索目录）

本目录是 Host V2 的 **macOS NSH 桌面探索工作区**（`longbridge/nsh` 0.11.1 / `9b9260c`），物理隔离于 `clients/gui/` 且不进入主干默认发布 CI 阻断。

## 本机非显性约束

- **工具链**：本目录的 `rust-toolchain.toml` 与主仓均固定到 `1.100.0`。这是两个 NSH 工作区的实测版本，不代表上游最低版本。
- **依赖源与版本对齐**：`ext/areal-nsh-native/Cargo.toml` 的 `nsh-core` 和 `verification/Cargo.toml` 的 `nsh-base`、`nsh-engine`、`nsh-testing` 必须与 `nsh` CLI 同源同版本，混用 crates.io 与 git rev 会产生双份 `nsh-core` 冲突。
- **macOS 窗口权限**：`nsh.json` 必须开启 `capabilities.application: true` 与 `capabilities.windows: true`，否则实窗启动直接报权限缺失。
- **macOS 首次运行**：在一台受管 arm64 Mac 上，冷建的 describe 通过严格验签，签名标志为 `adhoc,linker-signed`。CLI 报 SIGKILL 时，系统日志先记录 Apple 允许执行，再记录终端防护对同一路径的进程创建拒绝。重链复现。手工提前签名后再构建，Cargo 恢复了原来的 SHA-256 和 ad hoc 签名，CLI 仍失败。在 Cargo 最终产物上签名后，同一输入经 CLI 得到合法 JSON。直接执行也有成功样本，单条拒绝日志不能证明具体被杀 PID。结论限于这台受管机器，未证明 Apple 普遍要求信任链，也没有证据指向内存不足或 CLI 超时。
- **受管本地构建**：仅在获准的本机 shell 设置 `NSH_HELPER_IDENTITY` 为钥匙串中 Developer ID Application 证书的 40 位 SHA-1 指纹。未设置时保留原签名，CI 不需要证书。`scripts/nsh.sh` 让 CLI 通过项目内 Cargo 入口构建，核对本项目生成的 describe、test、macos-host 路径，只在实际产物不符合指定证书时签名并严格复验。禁止关闭系统防护或提交本地签名、证书和原始日志。
- **原生文本标识**：裸 `nsh` 不加载项目补丁。开发、构建、测试和打包统一使用 `scripts/nsh.sh`。它按 crates.io 校验和解包 `nsh-platform-macos 0.11.1`，应用 `patches/` 中的补丁，再通过 Cargo 配置只替换这个后端。上游 `access::props_changed` 把 testID 设在宿主视图，textbox 的外部 AX 元素实际是编辑器。多行文本视图现在与标签一样，从当前 Input 读取 identifier，不改变选区、焦点和组合输入处理。发布版 CLI 尚不透传应用的 Cargo `[patch]`。升级时先复验编辑器标识，若仍需补丁，再核对 CLI 对该工作区的支持。

## 分层边界

- `app-shell/`：唯一组合根，装配传输适配与 Feature 入口。
- `ui-kit/`：对齐 `packages/ui-tokens/tokens.json` 的单一设计原语，禁止导入 Feature 或传输实现。
- `features/chat/`：首个垂直切片，消费 `timeline + readingState + editor + availableActions`，经 `areal-nsh-native` 委托纯 Rust 共享状态机 `clients/client-core`。
- `transports/`：通过原生父连接、窗口票据和 GUI WebSocket 消费 Host 的权威状态。
- `ext/areal-nsh-native/`：独立 `[workspace]` nshm crate，桥接 `clients/client-core`。

## 本地验证

[macos-nsh](../../.github/workflows/nsh.yml) 仅供手动诊断。发版前在仓库根目录按[测试指南](../../docs/development/testing.md)运行 `make release-macos-checks SHA=<完整候选提交>`。CI 校验官方 arm64 CLI 归档，构建应用并运行无头测试。`scripts/nsh.sh build-macos-backend` 在测试生成的工作区编译 AppKit 补丁，`bash verification/verify.sh verify-graph` 校验 `.nsh/rust-describe` 和 `.nsh/rust` 均只解析到一个固定版本的 `nsh-core` 并使用该补丁，`bash verification/verify.sh rust-tests` 检查锁文件与依赖图并构建、测试两个 Rust 工作区。发布符号检查仍由 `rust` 入口执行。

```bash
# 一键校验 nsh.json 权限并静默过滤进度条执行 nsh check / nsh test
bash clients/nsh/scripts/smoke.sh --require-nsh
cd clients/nsh
# 真机 macOS 实窗交互与 1,500 轮 / 64 KiB 流式对比压测（离线压测台）
scripts/nsh.sh dev .
# 一键拉起隔离 Host + 流式模拟模型并用真实票据连接 NSH 实窗（不碰 ~/.areal，退出自动清理）
node scripts/dev-with-isolated-host.mjs
```

## 本机 Host 模式

开发模式 `scripts/nsh.sh dev .` 附着到本机正在运行的 Host，同包应用可用自带 CLI 请求启动。关闭窗口与普通退出只释放本端连接。明确重启时按原 Host 身份和代际核验停机回执。

Rust 读取 `host/auth-binding.json`，核验私有目录、启动标识、锁、同 UID、对端 PID 和令牌摘要。协商 `nativeDesktopV2` 后，控制令牌与 owner nonce 留在父连接内。会话环境只上传 Host 声明的名字，配置错误时保留原环境。设置快照按代际和修订号同步，缺口触发重读。终端窗口用原窗口身份重签，一次性票据绑定 `areal-nsh://app`，结束时检查 `terminals.settle` 的清理结果。

离线样本入口为 `scripts/nsh.sh dev verification/Demo.tsx`。仅带 `isolated-verification` 的独立验证 runner 允许夹具通过 `AREAL_NSH_TICKET_FILE` 指定同用户的 0600 文件。

NSH 使用票据绑定的 `Origin` 升级连接，在 `hello` 帧发送票据并核对 Host 身份、代际和协商能力。侧栏消费 `shell.subscribe` 和 `shell.updated`。打开已有会话调用 `session.open`，`session.updated` 由 Rust `SessionClientCore` 校验身份和序号后应用。发送使用 `session.send`，带原订阅代际、配置修订号和独立的命令 UUID。断线后先重新订阅并打开原会话，也可点 **Check Receipt**。客户端按原项目和 UUID 调用 `command.read`，未决回执继续显示 UNKNOWN。

## Swarm V1

Host 默认关闭 Swarm。启动时设置 `AREAL_SWARM_V1=1` 并协商成功后，会话工具栏才显示 Swarm。打开当前会话的群组或输入已有群组 ID，选择成员进入其会话。成员输入区发送纯文本，问题卡上的回复只解决所选问题。审批仍在原会话中处理。关闭面板只收起为摘要条。只读成员退出前不能在设置中取消只读或恢复默认配置。

从仓库根运行 `node --experimental-transform-types clients/nsh/scripts/dev-with-isolated-host.mjs --swarm`，用当前调试二进制、临时 HOME 和本地模型验证 12 个方法、3 类推送、4 个已占用的观察槽以及写后复读。该模式不会启动前台窗口。

## Gate 0 本机验证

在仓库根目录运行以下命令。使用 Node 24、Rust 1.100.0 和 macOS arm64，先安装根目录 Node 依赖。更新验证在隔离目录中准备本地候选版本，只检查状态、准备和回执。凭据写入使用同源码 Host 测试入口的独立文件库。其余服务使用 CLI 启动的 Host 和实际 Core，模型由本地 HTTP 夹具提供。

```sh
mkdir -p clients/nsh/.nsh
cargo build --locked -p areal-cli -p areal-runtime -p areal-runtime-fs -p areal-runtime-exec-native
python3 scripts/prepare-runtime-shell.py --profile debug
cargo test --locked -p areal-host --lib --no-run --message-format=json > clients/nsh/.nsh/host-build.log
cargo build --locked --manifest-path clients/nsh/ext/areal-nsh-native/Cargo.toml --example gate0
node --experimental-transform-types clients/nsh/verification/gate0.cjs
```

自定义 Cargo 输出目录时，设置 `NSH_GATE_BRIDGE` 为 gate0 示例程序的绝对路径，`AREAL_TEST_BIN_DIR` 指向 CLI 所在目录。执行 `scripts/nsh.sh test .` 时，Rust 和逻辑测试先运行，截图测试和窗口矩阵随后使用 macOS 离屏后端。矩阵由 `verification/visual.sh` 在本地启动受控网页。

## 真实 Host 端到端验证

从本目录直接运行 `bash verification/verify.sh host`，或按以下步骤分步执行。`AREAL_TEST_BIN_DIR` 指向已构建、含配套 Runtime 和私有 shell 的 `areal` 产物目录。准备步骤使用 NSH 0.11.1、Rust 1.100.0 和 Node 24。独立的 headless runner 加载 `nsh build` 产物及同版原生 `SessionBridge`。

```sh
scripts/nsh.sh build . -o .nsh/live-app
scripts/nsh.sh build verification/LiveProbe.tsx -o .nsh/live-probe
scripts/nsh.sh prepare-longbridge
cargo build --locked --manifest-path verification/Cargo.toml
node verification/local-host-e2e.mjs "$AREAL_TEST_BIN_DIR/areal" \
  verification/target/debug/nsh-host-verification .nsh/live-app .nsh/live-probe
```

脚本在短临时目录启动 Host、Core 和本地流式模型。先用实际 App 打开种子历史，再在同一 Host 上丢弃测试提交的真实受理响应。它断言 `textAppend` 已合入 Rust 会话投影、原连接关闭后提交进入 UNKNOWN、第二条连接核对同一回执、模型只收到一次提交。另用独立的 observe+approve 设备读取审批、答复并重复核查，检查一次工具写入、双向越权拒绝、撤权与中断。最后由默认原生入口连接，验证过期票据拒绝和 Host 换代后的重新发现。夹具退出时按原代际停止 Host，核对记录的进程已退出并删除临时目录。

## 0.11.1 兼容性样本

- 图标依赖为 crates.io 的 `nsh-icon` 和 `nsh-icon-lucide` 0.2.5。清单、NSH 锁文件和验证工作区固定 `longbridge/nsh-longbridge` 到 `dd2ea6f530912af43a46eae66582a07fb851571e`（0.1.0，由 `nsh` 0.11.1 CLI 与 `scripts/nsh.sh prepare-longbridge` 重定向到 `0.11.1`）。验证时检查各工作区仅解析一份 crates.io 的 `nsh-core 0.11.1`。
- `verification/tests/markdown.rs` 用独立测试模块将增量 Document 直接传给 JS，回传 Rust 后逐步比较完整解析，覆盖中文、未闭合标记和替换。`tests/EditorProbe.tsx` 用 RichEditorPlugin.captureKeys 捕获 Enter，测试先键入字符取得编辑焦点。已有会话和新对话草稿共用 `RichComposer`，基于 `RichEditor` 编辑纯文本，统一处理输入法组合、发送快捷键和长文本粘贴折叠。粘贴和拖入的文件经内容检查后沿用附件上传流程，图片可以在上传期间预览。`SessionBridge.pickFiles()` 使用系统多选对话框，返回路径数组，取消返回 null，错误拒绝 Promise。清单只打开 picker，不开放通用文件读写。
- `AppShellProps.slots` 的 sidebar、diff、surfaces 接收 ShellSlotProps，chat 复用 ChatFeatureProps。A2 消费 SessionBridge 的 sidebarPage、sidebarMove、sidebarSearch 和 sidebarExempt。A3 使用 MarkdownDocument.update、replaceFindRows、findInThread、isCurrentHit 及 pickFiles。命令先用 settleCommand 判断是否需继续核查，最终以 admitCommand 和 sendReceipt 结算。selectReceipt 确定原 owner 和候补来源。跨代显示经 sanitizedDisplay 清除交互字段。

## 验证入口

从仓库根准备同一提交的 Host，再运行全套无头验证。Rust 子命令检查两个锁文件、构建与测试、扩展 release 依赖与符号，并确认不存在 ui-probe 特性。它只覆盖扩展 rlib，无法证明正式应用包无监听端口。

```bash
.agents/scripts/with-ci-env.sh make build
export AREAL_TEST_BIN_DIR="$PWD/target/debug"
.agents/scripts/with-ci-env.sh bash clients/nsh/verification/verify.sh all
```

`all` 的首步是 `bash verification/verify.sh cold-start`，要求 macOS arm64。每轮新建空 target，先冷建再重链，共十轮。依赖可以命中编译缓存，最终 crate 用独立 metadata 强制重链。CLI 首次执行并生成 description 回执，验证程序检查产物时间戳、内容摘要、捕获到的子进程路径和直接执行结果，任意失败立即停止。后续 smoke 的 headless 测试也使用独立空 target。原始证据在私有的 `.nsh/cold-*` 目录，含系统日志和本地签名信息，仅限本机排查。

从 clients/nsh 单独运行官方窗口代理。先用 target 创建临时窗口。attach 只连接自己启动的离线会话，记录端口、服务 PID、主窗口 main，退出后关闭该会话。使用空闲端口，避免替换已有会话。

```bash
unset AREAL_NSH_TICKET_FILE
bash verification/verify.sh target
# 在独立终端启动本项目的开发服务器，记录其 PID
scripts/nsh.sh dev --server-only --host 127.0.0.1 --port "$PORT" verification/Demo.tsx
# 另一终端使用 target 步骤生成的本机调试宿主（默认 target 目录）
DEBUG_HOST=$(find target/debug -maxdepth 1 -type f -name 'nsh-app-*-macos-host')
"$DEBUG_HOST" --dev-server "ws://127.0.0.1:$PORT/ws" &
DEBUG_PID=$!
bash verification/verify.sh attach "$PORT" "$DEV_PID"
kill "$DEBUG_PID"
wait "$DEBUG_PID" || true
# 保持同一个开发服务器在线，使用本地已签名的 .app
scripts/nsh.sh package --target macos -o .nsh/package .
SIGNED_APP=".nsh/package/AReaL Harness NSH (Experimental).app"
# 仅限已获授权的受管本地验收
codesign --force --timestamp=none --options runtime --sign "${NSH_HELPER_IDENTITY:?}" "$SIGNED_APP"
bash verification/verify.sh release "$SIGNED_APP" "$PORT" "$DEV_PID"
bash verification/verify.sh media "$ABSOLUTE_WINDOW_MP4"
```

`tests/Window.test.tsx` 使用官方 id: 选择器，动态段为编码后的项目、会话、回合和条目键。sidebar.resize 对应 Widen，composer.stop 仅停止离线演示流，不代表 Host 支持取消。官方 accessibility、layout 和 viewStyle 提供角色、禁用状态、边界、裁切、背景和透明度。代理未提供的 AXIdentifier、焦点和选区仍记为 null。release 入口另外按 PID、可执行文件和窗口读取系统 AX，检查八个标识、原生文本角色、聚焦、选区和切换会话。向签名应用提供相同开发服务器地址，确认其运行期间没有监听端口且同一 attach 驱动明确报告无宿主。检查需要本机辅助功能权限。实际 VoiceOver 朗读和物理拼音需另验。

媒体入口需要 ffprobe 和 GUI 的 pnpm 依赖，仅传入本次隔离窗口的连续录像。每次生成独立的 .nsh/video-*/media-manifest.json，调用 audit:video 时同时指定 R-FLOW-015、任务、输出目录和 --dry-run。离线 fallback 的 verified:false 只证明格式兼容，不上传或认定视觉验收通过。

## 会话工作台

- **Terminal** 最多同时运行四个终端。点加号创建，用方向键切换标签，清屏和关闭只作用于当前标签。切换项目或线程会卸载原会话的全部终端。上次请求未确认清理时先点 **Check again** 核对。
- **Files** 按需展开文件夹，沿用 Host 默认过滤，每个目录最多显示 1,000 项。选中文件可只读查看不超过 2 MiB 的 UTF-8 文本。拖动分隔条调整阅读空间，**Copy path** 复制项目相对路径。
- 助手消息和已展开的历史消息在代码块上方显示语言与 **Copy**。逐行评审单条最多覆盖 1,000 行，每个字段最多 65,536 个字符，每组最多 32 条。

## Host 浏览器预览

打开已连接的线程，从工具栏选择 **Browser**，输入 HTTP(S) 地址后按回车。协商到 `browserInteractiveV1` 时，客户端请求 2× 画面，**Take over** 后可直接在侧栏使用鼠标、滚轮、键盘和输入法。未协商时使用默认每秒 5 帧的预览。**Return to agent** 等待 Host 返回新控制代次。

点选取按钮或 **Freeze** 冻结画面，再点击目标元素。出现选框后，**Add element to draft** 将 Host 返回的元素截图作为 PNG 附件加入当前会话草稿，发送前可预览或移除。**End selection** 退出选取。关闭侧栏只退订，需要结束页面时点 **Close page**。断线、切换线程或撤权会清屏，重连只在原 Host、项目服务代次和设备身份下重新订阅已知页面。不会重放写命令。

内置提供方默认拒绝配对设备。Host 所有者必须单独批准本机设备的 observe、submit，并在服务目录的 host/browser-permissions.json 为该设备、项目、规范工作区和当前代次显式授予 view、browse、capture。冻结 PNG 的 attachment.read 还需要 manage，普通预览不需要。不要给不可信设备管理权限。由 Host 所有者在私有目录原子替换该文件，权限 0600，保留其他项目的条目。示意字段如下，设备 ID 取自配对批准结果，其余取自本代 Host 描述和项目状态。

```json
{
  "hostGeneration": "<host generation>",
  "projects": {
    "<project id>": {
      "browser-<device uuid>": {
        "workspace": "<canonical workspace path>",
        "serviceGeneration": "<service generation>",
        "view": true,
        "browse": true,
        "capture": true
      }
    }
  }
}
```

移除条目或撤销设备后，Host 会在重新核权时断开订阅连接。换代后需重新授权。远端 PeerId 不能使用本机设备授权。外置提供方沿用其自己的 providerGeneration 策略。

在仓库根执行 make build、cargo build --locked -p areal-runtime-exec-native --bin areal-browser-worker 和 pnpm --dir clients/gui --filter @areal/browser-automation build。安装匹配的 Playwright Chromium。按上文设置 AREAL_TEST_BIN_DIR 并执行全套验证后，另跑 bash clients/nsh/verification/verify.sh browser。此入口使用隔离 Host、配对设备与有窗调试 worker，验证 JPEG、接管、冻结、坐标、归还、退订和关闭。不会替生产包批准钥匙串弹窗。

### 离线 Mermaid

在本目录执行 `npm ci` 后可运行 `npm run typecheck` 和 `npm run lint`。NSH 通过 `?url` 打包 `assets/mermaid/mermaid.min.js.gz`，首次需要图表时才读取。构建和运行均无需下载 Mermaid。更新时在空临时目录执行以下步骤，将压缩包及上游 LICENSE 一同放回该资产目录。

~~~sh
npm pack --ignore-scripts mermaid@11.17.2
tar -xzf mermaid-11.17.2.tgz package/LICENSE package/dist/mermaid.min.js
shasum -a 256 package/dist/mermaid.min.js
gzip -n -9 -c package/dist/mermaid.min.js > mermaid.min.js.gz
~~~

本版未压缩的 JS SHA-256 为 581ed7d74bd9048d0e3a91363927d72ef22942d7722546b27f7cc29e35390eb8。
