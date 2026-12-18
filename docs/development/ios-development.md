**中文** | [English](ios-development.en.md)

# 开发和验证 iOS App

> **移动界面已弃用。** iOS 现使用 NSH。React/Capacitor 移动壳、构建命令及验收记录仅供历史参考。桌面配对和浏览器访问继续保留。

移动壳使用 Capacitor 8.5.3 和 Swift Package Manager。`clients/mobile/ios/` 是受控 Xcode 工程，原生部署目标为 iOS 17.4。iOS 17.5 已通过真实 WKWebView 门禁，iOS 17.4 尚需在相应运行时复验。移动入口提供扫码或粘贴 Relay 链接、电脑确认等待页、连接状态与清除设备设置。设备身份由本地 Swift 插件保存到 iOS Keychain。项目页、每页 5 条的会话列表和共享 Messages 只读会话页已接入 Remote API。会话创建、发送、运行中排队、停止与模型配置使用同一命令恢复状态；审批、提问和 App 推送仍待后续切片。iOS 17.0 的真实 WKWebView 门禁因生产依赖缺少 `Promise.withResolvers` 而在 Noise 阶段失败。最低版本采用已提供该标准 API 的 iOS 17.4。

## 准备环境

安装 Xcode 26 或更高版本、iOS Simulator，以及符合 `clients/gui/package.json` 的 Node 和 pnpm。Capacitor 的要求见[官方环境说明](https://capacitorjs.com/docs/getting-started/environment-setup)。本机只有较新运行时不表示最低系统版本已验收。

GUI 构建遵循 GUI 的 Node engines，Relay CLI 固定使用 Node 24.2.0。两者不同时，测试夹具可通过 `AREAL_RELAY_NODE` 指定 Relay 的 Node 可执行文件；主 runner 和 pnpm 仍使用当前支持的 GUI Node。此变量不跳过 Relay 自身的版本检查，证据记录两种版本。

从仓库根运行依赖安装。移动包属于 GUI workspace，依赖统一写入 `clients/gui/pnpm-lock.yaml`。

```sh
pnpm --dir clients/gui install --frozen-lockfile
pnpm --dir clients/gui mobile:sync
pnpm --dir clients/gui --filter @areal/mobile open
```

`mobile:sync` 先构建 `clients/gui/renderer/mobile/index.html`，再运行 `cap sync ios`。官方生成的 SPM 库平台声明为 iOS 17，App 的部署下限为 iOS 17.4。库的较低下限不扩大 App 的可安装系统范围。构建产物只进入 `clients/gui/dist/mobile/`，Capacitor 的 `webDir` 指向这个目录。普通桌面和 Web Remote 构建不参与移动壳入口。修改 Web 源码后重新运行同步命令，再从 Xcode 或 `pnpm --dir clients/gui --filter @areal/mobile exec cap run ios` 启动。顺序遵循[官方开发工作流](https://capacitorjs.com/docs/basics/workflow)。

默认 Bundle ID 是开发占位值 `com.example.arealharness`。门禁脚本支持 `AREAL_MOBILE_BUNDLE_ID`，并把值作为仅 App 使用的 Xcode `AREAL_MOBILE_BUNDLE_ID` 设置传入。准备设备签名时，在 Xcode 工程和 Capacitor 配置中选定自己拥有的 Bundle ID，再配置开发团队。

## 日常开发快速循环

先使用符合 GUI engines 的 Node；Relay 夹具仍使用独立的 Node 24.2.0。移动命令会先构建共享 UI 包，适用于新 worktree。

```sh
pnpm --dir clients/gui mobile:dev
# 第二个终端；只选择自己的模拟器，不选择真机。
pnpm --dir clients/gui mobile:ios:live --target <simulator-udid>
```

开发服务器固定监听 `127.0.0.1:5174`，端口占用时直接失败，避免连接到另一个 worktree。浏览器打开服务器地址即可修改移动页面。CSS 使用热更新；脚本更新整页重载，重建连接和订阅所有者。离开页面时关闭连接并停止重连。原生模式继续使用 Keychain；浏览器开发替身只在页面内存保存身份，刷新后重新配对，扫码路径使用粘贴代替。它不提供原生密钥存储、权限或后台行为的验收证据。

`mobile:ios:live` 先确认服务器来自当前 worktree，再同步本地资源，临时设置生成配置的开发 URL，使用 MobileBuildMCP 构建并启动专用 Debug App；命令完成或失败后恢复生成配置。开发服务器继续提供更新。该入口避开 `native-run` 对旧 `Simulator.app` 路径的依赖。协议门禁、archive 或发布验证仍先运行 `mobile:sync`，使用本地打包资源。Live Reload 只面向本机模拟器页面开发；连接 Relay 时仍需符合 HTTPS origin 白名单、证书和 WSS 契约。本地验证 Relay 时使用隔离 HTTPS 夹具，并将测试页面的 origin 加入白名单。

CI 的 `mobile` 计划检查移动端 TypeScript 并安装锁定的 Relay 依赖。工作区与发送行为的本地检查见「验证移动工作区」。

## Agent 模拟器工具

`mobile:tools` 固定使用 MobileBuildMCP 2.7.1，在仓库根读取 `.mobilebuildmcp/config.yaml`。配置只启用模拟器、UI 自动化和调试工具，默认工程和 scheme 已设置；模拟器 ID 由调用者指定，避免选中其他任务的设备。

```sh
pnpm --dir clients/gui mobile:sync
pnpm --dir clients/gui mobile:tools simulator list --output json
pnpm --dir clients/gui mobile:tools simulator build-and-run --simulator-id <simulator-udid>
pnpm --dir clients/gui mobile:tools simulator snapshot-ui --simulator-id <simulator-udid>
pnpm --dir clients/gui mobile:tools ui-automation type-text --help
pnpm --dir clients/gui mobile:tools daemon stop
```

CLI 与 MCP 共用工具实现，Agent 可直接使用 CLI，不需要修改全局助手配置。需要 MCP 时，从仓库根以 `pnpm dlx mobilebuildmcp@2.7.1 mcp` 启动。具体参数以该固定版本的 `--help` 为准；构建成功、截图成功和 WebView 控件可操作分别取证。现有 `xcodebuild`／`simctl` 门禁继续负责确定性协议与恢复验收。

## 运行 WKWebView 握手门禁

先通过 `xcrun simctl list runtimes` 查看安装的运行时。默认使用 iOS 17.5，可以指定其他已安装版本。

```sh
pnpm --dir clients/gui test:mobile-handshake
AREAL_IOS_RUNTIME=17.4 pnpm --dir clients/gui test:mobile-handshake
```

脚本创建自己的 iPhone 模拟器，信任一次性夹具 CA，构建并安装 Debug App。App 在真实 `capacitor://localhost` WKWebView 中导入生产 `channel.mjs` 和 `wire.mjs`，经过严格 WSS、Relay、Noise Host pin、现有 `hello`、夹具 Observer 批准、内层 `ready` 和 `project.list`。它还运行错误 Host pin、错误证书名称和未信任 CA 的拒绝检查。脚本结束时停止夹具，并删除自己创建的模拟器。

结果默认保存在 `.scratch/ios-remote-v1/mobile-gate/`。每个系统版本有 JSON、构建日志和截图。`AREAL_MOBILE_EVIDENCE` 可以指定另一个证据目录。`AREAL_MOBILE_CASES=handshake` 可以只运行正向路径。缺失随机数、`crypto.subtle`、`AbortSignal.timeout` 或 `Promise.withResolvers` 会使兼容性门禁失败。握手仍尝试原有实现，以区分实际协议失败和运行时能力缺口。脚本不注入加密替代或兼容性 polyfill。

Debug 原生桥只在收到启动环境变量 `AREAL_MOBILE_PROBE` 时注入临时配对参数。参数和设备私钥只存在进程内存。桥向 App 容器写入公开 Peer ID 和脱敏结果，runner 读取后完成夹具批准。Release 编译不包含这个桥。夹具批准不代替桌面人工配对验收。

这个门禁只证明所运行系统上的移动壳与当前协议链路。它不证明真实供应商、Rust Core 执行、设备密钥存储、后台恢复、真机安装或 TestFlight 可用。

## 验证配对和设备存储

App 使用官方 `@capacitor/app` 8.1.2 处理前后台，使用官方 `@capacitor/barcode-scanner` 3.1.3 扫描 QR。相机权限说明在原生 `Info.plist`。扫码需要实际 iPhone 验证，模拟器的粘贴路径不能替代。

本地 `ArealKeychain` 插件只保存一台电脑的设备身份、Host pin、Relay origin、room、授权 revision 和待核对命令定位信息。单条 Keychain item 使用 `AfterFirstUnlockThisDeviceOnly` 并关闭同步。更新通过 `SecItemUpdate` 原子替换，首次写入使用 `SecItemAdd`。写入失败会提示本次连接可用但下次需重新配对。邀请秘密和输入草稿只保存在内存。Capacitor 的 `loggingBehavior` 设置为 `none`，避免原生插件响应中的身份记录进入调试日志。

进入后台会关闭连接并释放订阅，前台重新读 Keychain 并通过相同 Host pin 重连。清除设备先断开连接，再删除 Keychain 项；用户还需在电脑撤销原授权。撤销或协议不兼容会停止自动重连。

```sh
node --test clients/gui/scripts/mobile-device-store.test.mjs
```

这些门禁是开发检查。真机扫码、iOS 17.4、真实桌面人工确认、相机权限拒绝后的恢复、VoiceOver 与 TestFlight 仍需各自验收。视觉检查应与五屏参考稿逐态对照；顶部使用本地化“电脑”，因为现有 Host 契约不返回电脑显示名。截图不能替代 VoiceOver、真机键盘和最小系统版本检查。

## 验证移动工作区

配对后，独立的移动工作区经 Host 读取授权项目，按每页 5 条加载历史会话。会话页复用 Messages 和 Composer，模型与权限通过手机底部面板选择。验证时使用有多页会话的授权项目，打开历史，再新建会话、选择模型和权限并发送，确认消息和模型回复同步到会话。

用有回答权限的设备，从首页「待我处理」打开一个会话内的审批或同步提问。查看完整详情后提交决定，确认原 Core 轮次继续运行。模拟提交回执丢失时，重连应查询同一个命令 ID。只读设备可以查看会话，审批与回答入口需要 Host 的回答权限。

```sh
pnpm --dir clients/gui test:mobile-workspace-state
pnpm --dir clients/gui test:mobile-commands
```

命令测试覆盖首次发送和回执恢复。连接中断后，客户端使用原命令 ID 查询回执，草稿留在内存中。在手机壳中另行检查键盘、前后台切换与断线重连。

如果新会话的创建回执暂未找到，可选「另开新会话」。原请求仍可核对，现有草稿可发送到另一条会话。原回执晚到时，当前草稿和页面保持原位。

## 选择后续验证工具

先使用原生 `xcodebuild`、`simctl` 和结构化结果重跑门禁。需要 Agent 统一构建、启动和日志工具时，可评估社区 [MobileBuildMCP](https://github.com/getsentry/MobileBuildMCP)。本工程不依赖它。

业务页面形成后，采用 [Appium XCUITest 的 hybrid contexts](https://appium.github.io/appium-xcuitest-driver/latest/guides/hybrid/) 验证原生壳与 Web DOM 的切换。Debug 壳开启 `WKWebView.isInspectable`。评估 Maestro 时，先确认其[已知问题](https://docs.maestro.dev/extra-materials/troubleshooting/known-issues)中的 WebView 可访问性限制。

## 准备 Release archive 和 TestFlight

完成 Web 同步后，在 Xcode 配置拥有的 Bundle ID、版本号和开发团队，选择真实 iOS 设备目标并执行 Product → Archive。也可使用以下工程入口，签名配置由发行者提供。

```sh
xcodebuild -project clients/mobile/ios/App/App.xcodeproj -scheme App \
  -configuration Release -destination 'generic/platform=iOS' \
  -archivePath .scratch/ios-remote-v1/AReaL.xcarchive archive
```

手动签名时，向命令传入 `AREAL_MOBILE_BUNDLE_ID`、`DEVELOPMENT_TEAM`、`CODE_SIGN_STYLE=Manual`、`CODE_SIGN_IDENTITY` 和 `AREAL_MOBILE_PROVISIONING_PROFILE`。描述文件设置只应用到 App target。证书、描述文件和私钥放在 Git 之外。iOS 图标沿用桌面原图并合成到不透明黑色背景；启动页使用系统背景。

在 Archives organizer 选择 archive，使用 Distribute App → App Store Connect → Upload，检查签名证书、描述文件和 entitlements 后上传，按 [Apple 上传说明](https://help.apple.com/xcode/mac/current/en.lproj/dev442d7f2ca.html)继续 TestFlight 分发。上传需要明确的发行授权和凭据。内部测试包导出使用 `method=app-store-connect`、`testFlightInternalTestingOnly=true` 和拥有的签名描述文件，并在 App Store Connect 确认处理完成且已分配到目标内部组。包内 Noise 实现使用 Apple OS API 之外的标准加密算法，出口合规问题应据此如实填写。

结构检查可以另加 `CODE_SIGNING_ALLOWED=NO` 生成未签名 archive。它不代表可安装或可上传的发行包。Release 必须排除 DEBUG 配对诊断桥。当前本地门禁未完成真机扫码、锁屏推送或 TestFlight 验收。
