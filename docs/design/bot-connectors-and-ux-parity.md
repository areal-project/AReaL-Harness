**中文** | [English](bot-connectors-and-ux-parity.en.md)

# Bot 统一连接服务与移动端体验对齐设计

> 状态：设计提案（面向 `feat/bot-gateway-redesign` 后续实施）。本文定义 AReaL Harness（Rust Host + 桌面 GUI / 共享网页端）向 Remi 移动端（`areal-pa`）与新版 `bot-gateway` 对齐的契约、交互与验收边界。

## 1. 背景与目标

Remi 项目的 `bot-gateway` 与移动端 `areal-pa` 已完成一轮平台化演进，核心变化集中在四个方面：

1. **统一服务连接器与 0-Token 后台监听**：后端将旧的钉钉专用接口与外部单聊线程接口收敛为统一的多平台连接器路由（`/api/v1/oauth-connectors/{provider}`）和统一工具操作/异步监听账本（`/api/v1/bots/{id}/tool-ops`），并在原有**钉钉**、**个人电脑**之外新增了 **AntCode 蚂蚁代码**、**Arena 评测平台**、**九州发布**三项账号级授权。
2. **服务端驱动的结构化审批卡**：审批模型新增 `actionKind` 与 `presentation`，直接下发平台标签、风险等级、警示条与结构化参数字段，不再依赖前端关键字猜测。
3. **去技术黑话文案与三段式报错**：统一清洗 `sandboxd`、`Codex`、`Arena`、原始工具名及超时/限流/5xx 报错，并增加长等待安抚计时提示。
4. **旧 Board 能力退场**：移除已下线的 Board 开关、上传同步选项与托管说明。

当前 AReaL Harness 的 Rust Host（`core/host/src/bots/`）与 GUI（`clients/gui/renderer/src/bots/`）仍停留在旧的钉钉专用路由与基础审批卡阶段。本次设计的目标是在桌面端与共享网页端全量对齐上述 4 项能力，同时严格遵守 AReaL Harness 的架构分层、安全白名单与 [DESIGN.md](../../DESIGN.md)「安静的工程工作台」视觉规范。

### 非目标

- 不在 Rust Host 或 GUI 中保留旧路由的双轨回退逻辑（遵循前期 Beta 单一实现原则）。
- 不放宽 Electron `areal-core:open-external` 的 HTTPS/loopback 协议白名单，不引入 `dingtalk://` 自定义协议拉起。
- 不修改 `bot-gateway` 服务端实现；服务端接口契约以当前 `bot-gateway` 实际路由为准。

## 2. 已确认的核心决策

| 决策项 | 选定方案 | 理由与约束 |
| --- | --- | --- |
| 移植范围 | **全量 4 项对齐**：4 服务统一授权与新路由 + 结构化审批卡 + 人话文案/三段式报错 + 清理旧 Board 残留 | 避免协议迁移与 UI 体验割裂，一次消除旧路由失效与术语暴露问题 |
| 协议与路由兼容策略 | **直接切换新契约，不留双轨** | 符合仓库前期 Beta 原则；`bot-gateway` 已删除旧路由，保留双轨只会制造死代码与测试膨胀 |
| 连接服务视觉与操作栏 | **单一尾部控件（`连接` / `···` 菜单）+ PAT 按需展开 + 定制 SVG 品牌字形 + GUI 语义浅底** | 兼顾移动端清晰的操作密度与品牌辨识度，同时避免 iOS 强渐变与魔法色值，满足 `verify:design` 门禁 |
| 跨入口联动 | **全链路联动**：右侧 `BotInspectorPane`「权限边界」展示新增账号级授权状态与跳转入口；顶部 `BotProgressStrip` 统一展示钉钉与九州等活跃监听；`BotApprovalInbox` 动态按平台筛选 | 让授权、监听和审批在“对话主舞台、侧栏边界、收件箱、连接服务”四处共享同一事实源 |
| 外部授权链接安全边界 | **严格 HTTPS 协议边界**（桌面与共享网页一致） | 九州 BUC、AntCode PAT 页、钉钉网页授权均为 `https://`；统一走系统浏览器打开 + 复制链接/授权码兜底，零扩展 Electron 攻击面 |

## 3. 分层职责与数据流

依赖方向维持 `bot-gateway` ← **Rust Host** ← **GUI / 共享网页 Renderer**，桌面与共享网页共用同一套 Host 协议与 Renderer 组件。

| 层级 | 模块 | 职责与所有权 | 禁止承担 |
| --- | --- | --- | --- |
| Rust Host | `core/host/src/bots/store.rs`、`bots.rs`、`client.rs` | 严格路径解码与路由白名单、同源会话凭据注入、`commandId` 幂等去重、WS 事件中继（`connector.updated` / `tool_ops.updated`） | 解析或持久化外部平台 PAT、执行业务逻辑判断 |
| GUI 数据适配层 | `clients/gui/renderer/src/host-bots.ts` | 类型安全的 Host RPC 包装，暴露通用连接器与 `tool-ops` 方法，透出 `submissionUnknown` 语义 | 直接发起 `fetch`、自行持有凭据 |
| GUI 状态编排层 | `useBotsWorkspace.ts` + 新增连接器控制器 | 维护 4 个连接器状态字典、按 Bot 聚合 `tool-ops` 监听、`authEpoch` 过期响应丢弃、WS 事件合流 | 将 PAT 写入 localStorage 或全局持久缓存 |
| GUI 展示层 | `BotServicesView.tsx`、`BotOAuthConnectorCard.tsx`、`BotServiceIcon.tsx`、`BotInspectorPane.tsx`、`BotProgressStrip.tsx`、`BotCards.tsx`、`BotApprovalInbox.tsx`、`BotMessages.tsx` | 渲染连接器卡片、权限边界、活跃监听、结构化审批卡与人话化活动/错误反馈 | 手写魔法色值、暴露内部实现黑话 |

## 4. Host 与协议契约变更

### 4.1 Rust Host 路由白名单迁移

在 `core/host/src/bots/store.rs` 的 `is_allowed_route()` 中直接替换旧路由为统一路由：

| 变更动作 | HTTP 方法 | 规范化路径（`/api/v1/` 之后） | 说明 |
| --- | --- | --- | --- |
| 移除 | `GET` / `DELETE` | `connectors/dingtalk` | 旧钉钉专用接口，服务端已移除 |
| 移除 | `POST` | `connectors/dingtalk/connect` | 旧钉钉专用接口 |
| 移除 | `PATCH` | `connectors/dingtalk/scopes` | 旧钉钉专用接口 |
| 移除 | `GET` | `connectors/dingtalk/threads` | 旧用户级钉钉线程接口 |
| 移除 | `GET` | `bots/{id}/threads` | 旧单 Bot 外部线程接口 |
| 移除 | `POST` | `bots/{id}/threads/{tid}/check`、`close` | 旧外部线程操作接口 |
| 新增 | `GET` / `DELETE` | `oauth-connectors/{provider}` | 查询（支持 `?verify=1`）或断开任意已注册连接器 |
| 新增 | `POST` | `oauth-connectors/{provider}/connect` | 发起 OAuth 授权（空对象）或提交 PAT（`{ "token": "..." }`） |
| 新增 | `PATCH` | `oauth-connectors/{provider}/scopes` | 更新支持自定义 scope 的连接器范围（如钉钉） |
| 新增 | `GET` | `bots/{id}/tool-ops` | 查询某 Bot 的活跃监听与工具操作记录（支持 `?provider=...`） |
| 新增 | `POST` | `bots/{id}/tool-ops/watches/{wid}/check` | 立即触发一次 0-Token 监听轮询检查 |
| 新增 | `DELETE` | `bots/{id}/tool-ops/watches/{wid}` | 停止并关闭一条活跃监听 |

安全约束：
- `{provider}` 经既有的 `decode_path_segment()` 阻断百分号编码斜杠、控制字符与 `.` / `..`，并额外限定仅允许小写 ASCII 字母、数字、`-` 与 `_`（`[a-z0-9_-]+`）。
- 写操作（`POST` / `PATCH` / `DELETE`）必须经 `bots.command` 通道携带 `commandId`；其中提交 PAT 的请求体只在内存中单次透传给 `bot-gateway`，Host 不将其写入日志、错误消息或本地凭据文件。
- 说明：`host-bots.ts` 现有的 `listUserApprovals`（`GET /api/v1/approvals?status=pending`）在当前 `bot-gateway` 服务端尚未注册；维持既有「请求失败时按 `pendingApprovalCount` 扇出 `listMessages` 补齐」的兜底路径不变，不将未落地的 `/api/v1/approvals` 加入白名单，待服务端正式落地后一并放行。

### 4.2 WebSocket 实时事件

Rust Host `stream.rs` 已透明转发 `bot-gateway` 的 WS 帧至 `bots.event`；GUI 侧 `useBotsWorkspace.ts` 更新事件订阅：

- `connector.updated`：载荷为 `OAuthCLIConnectorState`。按 `payload.provider` 校验并更新对应连接器状态，自动收敛 `pending_auth` → `connected` 或 `expired`。
- `tool_ops.updated`：载荷为 `{ botId?: string; provider?: string }`。当 `botId` 存在时按 `provider`（或全部已启用 provider）重新拉取该 Bot 的 `/api/v1/bots/{id}/tool-ops`，同步更新顶部进度条与连接服务页的活跃监听列表。
- 移除旧 `thread.updated` 分支。

### 4.3 核心 TypeScript 类型扩展（`botTypes.ts`）

```ts
export type ConnectorAuthMode = "oauth_browser" | "oauth_device" | "pat";
export type PlatformConnectorProvider = "dingtalk" | "antcode" | "arena" | "jiuzhou";

export interface OAuthCLIPendingAuth {
  loginId?: string;
  verificationUrl?: string;
  userCode?: string;
  rawPrompt?: string;
  startedAt: number;
  expiresAt: number;
  authGeneration?: number;
}

export interface OAuthCLIConnectorState {
  provider: string;
  authMode?: ConnectorAuthMode;
  available: boolean;
  status: "disconnected" | "pending_auth" | "connected" | "expired" | "error";
  accountName?: string;
  externalUserId?: string;
  orgName?: string;
  email?: string;
  baseUrl?: string;
  tokenHint?: string;
  scopes?: string[];
  lastError?: string;
  connectedAt?: number;
  lastVerifiedAt?: number;
  pendingAuth?: OAuthCLIPendingAuth | null;
}

export interface BotAsyncWatch {
  id: string;
  botId: string;
  ownerUserId: string;
  provider: string;
  watchKind: string;
  externalRefId: string;
  externalSubRefId?: string;
  scopeKey?: string;
  targetSummary?: string;
  metaJson?: string;
  lastStatus?: string;
  lastCursor?: string;
  lastCheckedAt?: number;
  pollIntervalSec?: number;
  nextPollAt?: number;
  active: boolean;
  startedAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface BotToolOp {
  id: string;
  botId: string;
  provider: string;
  opId: string;
  approvalId?: string;
  targetSummary?: string;
  externalRefId?: string;
  externalSubRefId?: string;
  status: "awaiting_approval" | "dispatched" | "succeeded" | "failed" | "unknown" | "cancelled";
  errorMsg?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BotToolOpsSummary {
  provider?: string;
  watches: BotAsyncWatch[];
  ops: BotToolOp[];
}

export interface ApprovalSummaryField {
  label: string;
  value: string;
  highlight?: boolean;
}

export interface ApprovalPresentation {
  provider?: string;
  providerLabel?: string;
  riskLevel?: "low" | "normal" | "high" | string;
  tone?: CardTone | string;
  icon?: "send" | "shield" | "terminal" | string;
  tagLabel?: string;
  sectionLabel?: string;
  summaryFields?: ApprovalSummaryField[];
  warnings?: string[];
}
```

`BotApproval` 新增可选字段 `actionKind?: string` 与 `presentation?: ApprovalPresentation | null`。
`BotExternalThread["status"]` 新增 `"watching"`（用于钉钉群聊增量监控），并由纯函数 `asyncWatchToExternalThread()` 从 `BotAsyncWatch` 投影生成，避免前端维护两套线程状态。

## 5. 模块一：统一连接服务与 4 平台授权

### 5.1 连接器目录与能力矩阵

| 平台 | `provider` | `authMode` | 授权与管理方式 | 额外配置/辅助入口 | 活跃监听（`tool-ops`） | 断开后果 |
| --- | --- | --- | --- | --- | --- | --- |
| 钉钉 | `dingtalk` | `oauth_device` | 发起 Device Flow → 展示 `userCode` + 打开 HTTPS 授权页 / 复制链接 / 手动检查状态 | 账号级 Scope 开关：`dm_send`（单聊代发消息）、`dm_read`（自动读取单聊回复） | 单聊回复跟进、群聊增量关注 | 停止代发与感知回复，历史记录保留 |
| AntCode 蚂蚁代码 | `antcode` | `pat` | 点击「连接」展开行内密码框 → 粘贴 PAT → 服务端校验并加密保存；已连后通过 `···` 更换令牌 | 提供外链按钮「前往生成 PAT」指向 `https://code.alipay.com/profile/personal_access_tokens`（提示勾选 `api` / `read_repository` / `write_repository`） | 代码仓/PR 相关异步监听（若服务端产生） | 清除服务端加密 PAT，无法拉取/推送代码与提 PR |
| Arena 评测平台 | `arena` | `pat` | 点击「连接」展开行内密码框 → 粘贴 OpenAPI Token → 服务端校验并加密保存；已连后通过 `···` 更换令牌 | 提示文案说明在 Arena 控制台账户管理页生成个人 OpenAPI 令牌 | 评测/流水线监听（若服务端产生） | 清除服务端加密令牌，停止调用 Arena 平台能力 |
| 九州发布 | `jiuzhou` | `oauth_browser` | 点击「连接」发起授权并直接用系统浏览器打开内网 BUC 授权链接，卡片同时提供「前往浏览器授权」「复制链接」「检查状态」 | 无额外 Scope | 发布单进度监听（`deploy_release`） | 清除服务端九州 BUC 登录态，无法查询或触发发布 |

**个人电脑（Devices）**保留为第 5 张卡片，复用既有双入口配对（6 位配对码预览确认 + 5 分钟一键终端命令）与现有解绑确认弹窗，但头部与单台设备行交互对齐到新的单尾控风格（`添加`/`收起` + 设备行 `···` 菜单含解绑）。

### 5.2 视觉与组件收敛（对齐 `DESIGN.md`）

1. **定制品牌图标组件 `BotServiceIcon.tsx`**：
   - 移植 Remi `ServiceIcon.tsx` 的 7 组纯矢量路径（`dingtalk` 羽翼、`antcode` 合并分支、`arena` 三柱星芒、`jiuzhou` 火箭、`devices` 笔记本、`knowledge` 书页、`schedule` 时钟），以标准 React `<svg viewBox="0 0 40 40">` 渲染。
   - **底色严格收敛为 AReaL GUI 语义浅底**：不复制移动端强渐变与高光描边，而是通过 `bots-workspace.css` 中基于现有设计 Token 的浅底类名表达区分度（例如 `is-brand` / `is-info` / `is-success` / `is-warning` / `is-neutral`），确保亮暗主题与 `pnpm --dir clients/gui verify:design` 全部通过。
2. **统一单尾控卡片组件 `BotOAuthConnectorCard.tsx`**：
   - **头部**：左侧 `BotServiceIcon`（32×32 或 36×36，圆角 `var(--radius-control)`）+ 标题与单行状态副文案（已连接显示绿点 + `已连接 · 组织 · 账号 · tokenHint`；未连接显示服务简介；等待授权/过期/服务端未开启显示对应状态点与说明）。
   - **单一尾部控件**：
     - `disconnected` / `expired`：单个主按钮 `连接` / `重连`（服务端 `available === false` 时禁用并提示「服务端暂未开启」）。对于 `pat` 模式，点击切换展开/收起行内令牌表单，按钮文字对应切为 `收起`。
     - `pending_auth`：次级按钮 `重新获取`，同时卡片主体展示待授权面板。
     - `connected`：复用 `@areal/ui` `DropdownMenu` 的图标触发按钮（`···`，带清晰 `aria-label="管理{服务名}"`），菜单项按模式组合：
       - `更换访问令牌`（仅 `pat` 模式）
       - `重新检查连接`（触发 `verify=1` 实时校验并弹出 Toast 反馈）
       - 分隔线 + 危险项 `断开连接`（触发 `ConfirmDialog`，按钮写明具体后果如「断开 AntCode / 保持连接」）。
   - **表单与安全细节**：PAT 输入框使用 `type="password"`（配合明确 `<label>` 而非仅靠 placeholder），提交成功后立即清空组件内存中的 `tokenInput`，并关闭表单、刷新连接器与关联监听、给出成功反馈。
   - **活跃监听区**：连接状态下若当前账号任一 Bot 存在 `active === true` 的该平台 `BotAsyncWatch`，在卡片底部分隔线下方展示「后台监听中（N）」列表，每行显示目标摘要、所属 Bot 名与外部单号、状态 `Badge`、点击跳转对应 Bot 对话，以及「停止」按钮。
   - **统一刷新动作**：页面顶部提供「同步全部状态」按钮（对应移动端下拉刷新），并行刷新 4 个连接器（对 `connected` / `pending_auth` 带 `verify=1`）、全部 Bot 的 `tool-ops` 以及个人电脑列表。
   - **错误展示**：所有连接器与设备卡片的错误统一通过 `formatUserError()` 格式化为三段式 `Callout`（摘要 + 数据安全与下一步建议 + 可展开原始技术详情）。
3. **内置能力页瘦身**：
   - 将原内置能力列表中涉及 Board 托管的描述移除，聚焦保留且对齐移动端的两类核心内置能力（「协作知识库」「后台定时巡检」，可辅以「审批护栏与结构化卡片」简述），同样配 `BotServiceIcon`。

### 5.3 跨入口联动设计

1. **右侧 `BotInspectorPane`「权限边界」**：
   - 保留现有钉钉「单聊代发」「自动读取同事单聊回复」两个账号级 `Switch` 与「已放行免再问专项」。
   - 在同一 `SettingsGroupCard` 内新增 3 行账号级只读状态摘要：**AntCode 蚂蚁代码**、**Arena 评测平台**、**九州发布**，右侧显示 `已连接`（`success`）/ `待确认`（`warning`）/ `未连接`（`neutral`）`Badge`，并在卡片头或行尾提供「管理连接服务」按钮，点击直接切换 `activeView` 到 `"services"`。
   - 切入 Bot 或打开 Inspector 时若尚未拉取过各连接器状态，自动按需拉取一次，避免呈现过期的「未连接」。
2. **对话顶部 `BotProgressStrip`**：
   - 数据源由旧 `threadsByBot` 切换为当前 Bot 的全部 `toolOpsByBot[botId]` 中的活跃 `BotAsyncWatch`（含 `dingtalk` 单聊/群监控、`jiuzhou` 发布单进度等）与 `routinesByBot[botId]` 共同构成。
   - 折叠条摘要：优先展示主专项任务进度与待回复/待发布监听计数（如 `等 张三 回复`、`九州发布监听中（1）`、`群聊关注中（2）`）。
   - 展开抽屉按平台分组展示：
     - **钉钉协同与群聊关注**：通过 `asyncWatchToExternalThread()` 投影，支持「立即查一次」「起草回复/跟进」「停止跟进」。
     - **平台任务监听（九州发布等）**：展示发布目标摘要、外部单号、`lastStatus` `Badge`、上次/下次巡检时间，支持「立即查状态」与「停止监听」。

## 6. 模块二：服务端驱动的结构化审批卡与收件箱

### 6.1 审批分类与元信息解析（`botReconcile.ts`）

重构 `classifyApprovalCard(approval: BotApproval)`，优先级如下：

1. **第一优先级：服务端 `approval.presentation`**：
   - 直接读取 `provider`、`providerLabel`、`riskLevel`、`tone`、`icon`、`tagLabel`、`sectionLabel`、`summaryFields`（过滤空项）、`warnings`（过滤空字符串）。
   - `isHighRisk = presentation.riskLevel === "high" || normalizedTone === "danger"`。
   - `categoryKey` 取规范化的 `presentation.provider`（缺失时归为 `"general"`），`categoryLabel` 取 `presentation.providerLabel` 或 `tagLabel`。
2. **第二优先级：无 `presentation` 时的最小兜底**：
   - 仅保留本机电脑特征判断（`actionTitle` 以 `本机 Codex` / `你的电脑` 开头，或 `impact` 同时包含 `设备：` 与 `项目：`），归为 `device`；其余归为 `general`（`操作确认`）。不再做容易误判的全局中文关键字正则猜测。

### 6.2 `BotApprovalCard` 结构化渲染（`BotCards.tsx`）

基于既有 `@areal/ui/compositions` `DecisionCard` 扩展，不另起炉灶：

- **头部标签与图标**：使用 `meta.tagLabel` 与 `meta.icon`（`send` / `shield` / `terminal`），高危卡片通过 `DecisionCard` 的语义 `kind`（如 `danger` / `warning` / `dingtalk` / `device`）表达边框与标题色阶。
- **高危 / 风险警示条**：当 `meta.warnings.length > 0` 时，在标题下方渲染语义 `Callout`（高危用 `danger`，普通提示用 `warning`），逐条列出警示文案（例如九州生产环境变更提示、不可逆发布提醒）。
- **结构化参数区**：当 `meta.summaryFields.length > 0` 时，渲染紧凑两列 `<dl>` 键值列表（左侧 muted 标签、右侧值，支持 `field.highlight` 强调着色），在展开详情前即一目了然展示仓库/分支、发布环境/版本、接收人等关键审批要素。
- **已结算状态**：审批通过/拒绝后保留紧凑摘要与结构化关键参数（或提案摘要），并正确区分 `once` / `routine` / `bot_rule` 三种 `decisionScope` 文案。

### 6.3 全局「待你拍板」收件箱（`BotApprovalInbox.tsx` & `botApprovalStore.ts`）

- 将 `ApprovalInboxCategory` 从写死的 `"all" | "dingtalk" | "device" | "general"` 演进为 `"all" | string`（以规范化的 `provider` 为键）。
- `BotApprovalInboxItem` 新增 `providerKey: string`、`providerLabel: string`、`isHighRisk: boolean`。
- 顶部筛选芯片条动态聚合当前待审批项中出现的平台（始终保留「全部」，其余按出现顺序或固定优先序展示非零分类，如「钉钉」「AntCode」「九州发布」「个人电脑」「其他」），当存在高危项时可额外展示「高危」快捷筛选或高危角标。

## 7. 模块三：用户态文案、长等待安抚与三段式报错

新增两个纯函数模块，严格遵循 [DESIGN.md](../../DESIGN.md) 的 UX Writing 铁律：

1. **`clients/gui/renderer/src/bots/botUserCopy.ts`**：
   - `humanizeBotActivity(raw, phase)`：将 `pa-sandboxd`、`sandboxd`、`Codex`、`Arena`、`调用网关工具 xxx`、`专属电脑` 等后端/技术表述翻译为平静自然的中文状态（如 `正在准备中…`、`正在思考并处理中…`、`正在执行操作…`），同时补充 `antcode_*`、`arena_*`、`jiuzhou_*`、`dingtalk_*` 工具友好动词映射。
   - `humanizeStepLabel(raw)`：清洗 `StepsDisclosure` 折叠步骤列表里的原始工具名和沙箱/Codex 措辞。
   - `humanizeErrorMessage(raw, completedSteps)`：在 `BotMessages.tsx` 渲染 `msg.kind === "error"` 消息时，对超时、限流（429/TPM/额度超限）和服务端瞬时波动给出带已完成步数保留说明与「回复继续」引导的文案。
   - `formatAssistantWaitHint(elapsedSec)`：当流式/活动状态持续达到 12 秒及以上时，展示平和计时安抚（`< 60s`：「已进行 X 秒 · 可随时离开，完成后通知你」；`>= 60s`：「正在持续处理（已 X 分 Y 秒）· 可先忙别的，好了会自动发消息给你」）。
2. **`clients/gui/renderer/src/bots/botErrorCopy.ts`**：
   - `formatUserError(rawInput, fallback)`：输出 `{ summary, guidance, detail? }` 三段式结构（发生了什么 + 数据未受影响保证 + 下一步建议），原始错误字符串仅当含技术特征时放入 `detail`，由 UI 以折叠详情呈现。
3. **接入点**：
   - `botTypes.ts` `computerFriendlyBanner()`：去除「专属电脑」字样，改为走 `humanizeBotActivity()`。
   - `BotMessages.tsx`：流式活动行接入 `humanizeBotActivity()` + 1 秒间隔计时器渲染 `formatAssistantWaitHint()`（仅在活动态开启计时，空闲时清理定时器）；`StepsDisclosure` 接入 `humanizeStepLabel()`；`msg.kind === "error"` 接入 `humanizeErrorMessage()`。
   - `BotServicesView.tsx`、`BotOAuthConnectorCard.tsx`、全局错误条：接入 `formatUserError()`。

## 8. 模块四：清理旧 Board 残留

随 `bot-gateway` 退役 Board 一并清理以下残留：

| 文件 | 清理内容 |
| --- | --- |
| `core/host/src/bots/client.rs` & `tests.rs` | 移除 `probe()` 返回体与测试夹具中的 `boardEnabled` 字段 |
| `clients/gui/renderer/src/host-bots.ts` | 移除 `UploadAttachmentParams.syncToBoard` 与 `parseProbeResult()` 中的 `boardEnabled` |
| `clients/gui/renderer/src/bots/botTypes.ts` | 移除 `BotProbeResult.boardEnabled`、`BotRoutine.boardId`/`boardUrl`、`BotExternalThread.boardId`、`BotRunManifest.boardEnabled` |
| `clients/gui/renderer/src/bots/useBotsWorkspace.ts` | 移除默认 probe 对象中的 `boardEnabled` |
| `clients/gui/renderer/src/bots/BotComposer.tsx` | 移除附件/笔记上传弹窗中的 `syncToBoard` 勾选状态与提交参数 |
| `clients/gui/renderer/src/bots/BotAccountView.tsx` | 移除服务探测结果中的 `Board 托管` `Badge` |
| `clients/gui/renderer/src/bots/BotServicesView.tsx` | 更新内置能力列表，移除已失效的 Board 托管文案 |

## 9. 分期实施计划

为便于小步验证与独立评审，建议拆为 4 个顺序切片：

1. **切片 1：Rust Host 路由迁移与清理**
   - 更新 `core/host/src/bots/store.rs` 路由白名单与 `{provider}` 段校验、`client.rs` 去除 `boardEnabled`、补全 `bots/tests.rs` 正反路由测试。
2. **切片 2：GUI 数据与状态层重构**
   - 扩展 `botTypes.ts` 与 `host-bots.ts`（统一连接器与 `tool-ops` 接口，移除旧 DingTalk/Threads/Board 接口）。
   - 新增连接器状态管理模块（可独立单测），接入 `useBotsWorkspace.ts`（4 个连接器状态、按 Bot 拉取 `tool-ops`、`connector.updated` / `tool_ops.updated` 事件、账号切换 `authEpoch` 重置）。
3. **切片 3：连接服务页与跨入口联动 UI**
   - 实现 `BotServiceIcon.tsx` 与 `BotOAuthConnectorCard.tsx`，重构 `BotServicesView.tsx`（4 连接器 + 个人电脑 + 精简内置能力）及对应样式。
   - 更新 `BotInspectorPane.tsx`「权限边界」与 `BotProgressStrip.tsx` 统一监听展示。
4. **切片 4：结构化审批、人话文案与收口**
   - 更新 `botReconcile.ts`、`BotCards.tsx`、`botApprovalStore.ts`、`BotApprovalInbox.tsx`。
   - 新增 `botUserCopy.ts`、`botErrorCopy.ts` 并接入 `BotMessages.tsx`、`BotServicesView.tsx` 等处；清理 `BotComposer.tsx` / `BotAccountView.tsx` 中的 Board 残留。

## 10. 验证与验收矩阵

| 层次 | 验证命令 / 入口 | 关键验收点 |
| --- | --- | --- |
| Rust Host 单测 | `cargo test -p areal-host bots` | 新路由白名单放行、旧路由返回 `FORBIDDEN`、非法 `{provider}`（含编码斜杠/大小写穿越）被拒、PAT 提交不写盘不泄露、`commandId` 幂等与 `UNKNOWN` 语义不回退 |
| GUI 单元与组件测试 | `pnpm --dir clients/gui test`（重点覆盖 `host-bots.test.ts`、`botsWorkspace.test.tsx` 及新增 `botUserCopy.test.ts`、`botErrorCopy.test.ts`） | 3 种认证模式完整状态机、PAT 提交后内存清零、`connector.updated`/`tool_ops.updated` 实时同步、带 `presentation` 的结构化审批卡（含高危警告与字段高亮）、动态收件箱筛选、文案与三段式报错映射 |
| 设计系统与类型门禁 | `pnpm --dir clients/gui verify:design`、`pnpm --dir clients/gui typecheck` | 零魔法色值、零未登记样式穿透、品牌图标在亮/暗主题均使用语义 Token |
| 共享网页与桌面验收 | 网页 `test:web-journeys` + 隔离 Electron 启动核对亮暗主题与窄窗口 | 连接服务页 5 种状态（未连/待授权/已连/过期/错误）渲染正常；外部链接仅走 HTTPS；Inspector 权限边界跳转正常；顶部进度条可检查与停止监听 |
| 文档校验 | `python3 scripts/check-docs.py` | 中英文配对、链接与锚点全部通过 |
