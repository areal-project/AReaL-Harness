**中文** | [English](0017-one-protocol-one-ui.en.md)

# 0017：Host 是唯一入口，客户端共用一套协议和一份界面

状态：已接受；Node 工作台过渡已退役，GUI 业务由 Rust Host 承接。统一协议与各端能力仍按实际入口验收。本文在 [ADR 0016](0016-shared-host.md) 的所有权之上，决定客户端如何连接与界面如何复用。它取代[共享 Host 实施规格](../development/shared-host-spec.md) H2 中"Renderer 与 Core 的连接方式不变"的表述：当前 Renderer 经 Host 协议订阅业务，Electron IPC 只提供原生外壳状态与能力，并不直连 Core。

## 背景

共享 Host 落地后仍有三个客户端入口：GUI 经 Electron Main 的 48 个桌面命令，远程网页与手机经 Host 内的 Remote Gateway，TUI、CLI 与本地网页向 Host 取 Core 描述后直连 Core。界面也有四份：GUI Renderer、远程网页、手机页面和 `clients/web`。发送、停止、审批、配置与队列在 Main（JS）和 Gateway（Rust）各实现一遍。Main 仍持有约 2.7 万行业务代码，浏览器与手机无法复用。

原生父连接协商 `surfaceV2` 后，NSH 模式 A 从客户端进程持有的只读回环快照加载。关闭最后一个视图或父连接断开即停止提供资源，重连后新文档绑定新连接的 Host 端口。普通 Web 仍使用 Host 内快照，Electron 沿用包内协议。详见[模式 A](../api/host.md#模式-a-独立管理页)。

## 决策

1. **客户端只是投影。** 客户端只保存可重建的投影和未发送草稿。Thread、Turn、Task、回执以 Core 为准，跨项目数据以 Host 为准。
2. **Host 是唯一客户端入口。** GUI、网页、手机、TUI、CLI 都只连 Host。Host 认证、授权、按 `projectId` 路由并按需唤醒 Core。项目服务与 Core 不面对客户端；TUI 直连 Core 只保留为开发与排障入口。
3. **一套协议，多条传输。** 方法与消息沿用 Host 现有封装 `{version,id,method,params}` 和 Gateway 方法表，由 `schemas/` 下一份 schema 生成 Rust 与 TypeScript 类型。本机 GUI 与浏览器用 Host 直接监听的 `127.0.0.1` WebSocket；TUI、CLI 用 Unix socket；远程用 Noise（Direct 或 Relay）。三条传输承载同一组方法。
4. **一份界面，多个外壳。** GUI 和网页运行同一份 React 构建。iOS 使用 NSH，原 React/Capacitor 移动壳已弃用。Electron 外壳提供窗口、通知、文件对话框等原生能力，以及由外壳登记到 Host 的桌面工具；浏览器不提供额外能力也能完整使用。界面按能力显示入口，不按端分支。

   **macOS 实验例外。** 自本修订合入起 90 个自然日内，仅 macOS 实验分发可用 NSH 实现窗口、菜单与快捷键、项目和会话侧栏、消息时间线、输入与草稿、只读 diff，以及 BrowserService 预览与接管。Electron 保持默认发布与回归基准。网页和设置、诊断、任务管理、管理后台等低频界面继续使用同一份 React 构建。实验外壳通过已认证的 Host 网页入口打开已支持的低频页面。

   各端共用同一 Host 协议、授权和原始回执，禁止新增业务 IPC。共享行为必须通过同一组跨语言契约向量，设计令牌来自同一来源。第 90 日前，客户端和 Host 维护者须根据签名窗口同场回放、输入与滚动正确性、资源消耗、恢复及隐私证据，以书面 ADR 决定采纳、续期或撤回。到期无新决议授权继续时，停止实验分发，回到 Electron。

   Electron 在 v1 协商 `runtimeMetadataV1` 后才使用运行包摘要。多条连接必须属于同一代。缺少共同控制协议或必要写能力时禁止写入，改由原版本管理，绝不直接打开活 Store。NSH 的原生接入单独验收。

5. **能力按授权与资源给，不按端。** 设备授权分为查看、提交、审批、管理。手机默认获得前三级，管理（凭据、配对、删项目）在配对时单独勾选。保留的限制只有分页、单帧大小与分块上传等资源上限，由 `hello` 告知；不保留按端写死的会话类型、附件或 Workflow 限制。
6. **业务由 Rust Host 与 Core 承接。** 早期通过 Host 监督的 Node 工作台服务完成协议迁移；该过渡服务现已删除。跨项目业务与执行准备归 Host，项目执行与历史归 Core。独立 Node Relay 保留传输职责，不拥有业务状态。

## 取舍

- 本机多经过 Host 一跳，延迟可忽略；换来的是一处认证、一份清单和一套实现。性能风险在推送数据量，所以同步必须是清单订阅加单会话订阅，不推全量。
- 删除 Node 工作台进程与私有业务传输，减少重复状态和监督路径。Electron、浏览器适配及本地 Relay 仍使用 Node；发行布局继续携带这些能力所需资源。
- 统一协议后，旧桌面 IPC 在迁移期间并存。新功能只进协议，旧 IPC 只删不增。
- 已发布的 iOS 与 PWA 客户端按原方法表继续工作。新能力只通过 `hello` 协商加入。

## 不变

同一 Host 独占主连接、登记、操作账本、journal 和调度写入。项目恢复索引可从原账重建。停止诊断由本机连接协商，升级仍需受控停机。

不改 Core Store 格式，不移动数据目录，不改监督链与清理证明。UNKNOWN 不重放、受理回执优先、单写者继续有效。实施与验收见[实施规格](../development/one-protocol-spec.md)。

### 会话后端边界

Host 通过 AgentAdapter 路由会话操作。生产只注册 NativeCoreAdapter，原生 Core 继续拥有线程、受理和执行证据。Host 在派发前固化命令关联，原生记录省略后端字段。非原生关联必须同时具备 backendId、ledgerBinding、sessionEpoch，对账只查原绑定和 operationId，缺证据保持未知，不合成 nativeRequestId。测试适配器仅验证此契约，不启动外部进程，也不使用 Core Store。客户端按连接协商会话能力和模型分页，服务按项目策略、设备授权与当前资源收窄适配器能力。
