**中文** | [English](bot-connectors-and-ux-parity.en.md)

# Bot 服务连接器声明式下发与桌面/网页体验架构

## 背景与目标

Bot 工作台（Desktop 与共享 Web 共用同一套 Renderer 与 Host 协议）接入可配置的外部 `bot-gateway` 服务。为保证开源代码库零内部硬编码，同时让需要授权的私有/企业集成服务仅对已登录且有权限的用户可见，系统采用**服务端声明式下发（Gateway Descriptor）**架构：

1. **统一服务连接器与 0-Token 后台监听**：Host 层仅作为受控薄代理，透传 `/api/v1/oauth-connectors`（清单）、`/api/v1/oauth-connectors/{provider}`（状态/断开/授权/权限范围）及 `/api/v1/bots/{id}/tool-ops`（工具操作与异步监听账本），不硬编码任何特定平台标识。
2. **授权隔离与空态零泄露**：连接器清单、自定义工具标签（`toolLabels`）及依赖连接器的快捷模板（`quickTemplates`）均由 `bot-gateway` 在用户登录后按账号与组织权限返回。未登录、公网用户或服务端返回空清单时，Desktop 与 Web 自动隐藏「平台服务」分组、新建 Bot 的平台授权徽标以及右侧检查器的外部连接器行，仅展示通用能力（个人电脑、知识库、定时任务）。
3. **统一交互与安全边界**：桌面端与共享网页端共用同一套连接器卡片渲染器、错误分层文案与严格 HTTPS 外链校验，不放宽 Electron IPC 或自定义协议白名单。

---

## 一、Host 路由与安全边界

Host 层（`core/host/src/bots/store.rs`）按严格百分号解码后的 `(method, canonical path)` 白名单放行连接器相关请求：

| 路由 | 方法 | 职责 |
| --- | --- | --- |
| `/api/v1/oauth-connectors` | `GET` | 拉取当前登录用户有权访问的连接器声明清单、工具文案表及快捷模板（支持 `?verify=1`） |
| `/api/v1/oauth-connectors/{provider}` | `GET` / `DELETE` | 读取单个连接器状态（支持 `?verify=1`）或断开连接（`provider` 仅允许 `^[a-z0-9][a-z0-9_-]{0,63}$`） |
| `/api/v1/oauth-connectors/{provider}/connect` | `POST` | 发起 OAuth 授权或提交个人访问令牌（PAT） |
| `/api/v1/oauth-connectors/{provider}/scopes` | `PATCH` | 更新连接器细粒度能力开关 |
| `/api/v1/bots/{id}/tool-ops` | `GET` | 拉取 Bot 的工具操作与异步监听账本（支持 `?provider=...`） |
| `/api/v1/bots/{id}/tool-ops/watches/{watchId}/check` | `POST` | 手动触发一次异步监听状态检查 |
| `/api/v1/bots/{id}/tool-ops/watches/{watchId}` | `DELETE` | 停止一条异步监听 |

关键安全约束：
- **认证代际校验（`expectedAuthEpoch`）**：PAT 提交、OAuth 发起、Scope 更新和断开操作均携带当前 `authEpoch`，跨账号切换时在 Host 锁内拒绝过期写入，避免把凭据提交给错误账号。
- **凭据防回显**：PAT 错误响应在 Host 与前端均做脱敏处理，不进入日志、CommandLedger 或界面错误状态。
- **严格 HTTPS 外链边界**：`tokenPageUrl` 与 `pendingAuth.verificationUrl` 仅允许 `https://` 或开发态精确回环 `http://`（`localhost` / `127.0.0.1` / `[::1]`），拒绝含 userinfo 的 URL 与任意自定义协议。

---

## 二、Gateway Descriptor 协议（`GET /api/v1/oauth-connectors`）

`bot-gateway` 鉴权通过后，按当前用户/组织权限返回如下 JSON 载荷：

```json
{
  "connectors": [
    {
      "provider": "example-git",
      "authMode": "pat",
      "title": "Code Host",
      "shortLabel": "Code Host",
      "icon": "code",
      "disconnectedDescription": "Bind a personal access token to read repositories and open pull requests.",
      "connectedDescription": "Repository access enabled; pull requests require approval.",
      "authGuide": "Complete sign-in in your browser:",
      "disconnectTitle": "Disconnect Code Host?",
      "disconnectDescription": "Clears the encrypted token on the gateway.",
      "disconnectConfirmLabel": "Disconnect",
      "scopeHeading": "Authorized scopes",
      "scopeOptions": [
        { "key": "repo_read", "label": "Read repositories", "description": "Allow read-only queries." }
      ],
      "tokenPageUrl": "https://git.example.com/settings/tokens",
      "tokenPageLabel": "Generate PAT",
      "tokenPlaceholder": "Paste Personal Access Token",
      "tokenHelperText": "Stored encrypted on the gateway server:",
      "grantLabel": "Code Host",
      "supportsExternalThreads": false,
      "state": {
        "provider": "example-git",
        "authMode": "pat",
        "available": true,
        "status": "disconnected",
        "scopes": [],
        "pendingAuth": null
      }
    }
  ],
  "toolLabels": {
    "example_create_pr": "整理合并请求确认卡"
  },
  "quickTemplates": [
    {
      "key": "repo-assistant",
      "title": "代码协作助手",
      "subtitle": "跟进代码评审与分支状态",
      "shape": "cloud",
      "color": "#0A84FF",
      "requiresConnector": "example-git"
    }
  ]
}
```

### 字段约定
- **`authMode`**：支持三种标准交互形态：
  - `oauth_device`：展示设备码 + 系统浏览器授权链接 + 复制链接/授权码 + 状态轮询；
  - `oauth_browser`：点击连接后自动在系统浏览器打开授权链接，并保留打开/复制/检查状态兜底；
  - `pat`：行内密码框提交个人访问令牌，可选提供 `tokenPageUrl` 外链跳转。
- **`icon`**：前端只接受内置通用语义图标枚举（`chat` | `code` | `deploy` | `eval` | `cloud` | `plug`），不渲染服务端传来的原始 SVG，避免 XSS 与商标耦合。
- **`state`（可选内联）**：推荐在清单响应中直接内联各连接器当前状态以消除 N+1 请求；若省略，前端按单连接器接口补拉。
- **`toolLabels`（可选）**：仅在当前登录会话内存中生效，用于将网关专有工具名翻译为自然语言活动描述；登出或切换账号时立即清空。
- **`quickTemplates`（可选）**：与前端内置通用模板（深度调研助手、持续跟进观察员、每日情报整理）合并去重；声明了 `requiresConnector` 的模板仅在该连接器存在时显示。

---

## 三、前端状态一致与用户体验收敛

1. **版本门控与单调合并**：`useBotsWorkspace` 为每个连接器维护单调版本号，迟到的 `GET` 或清单快照不得覆盖更新的写操作或 `connector.updated` WebSocket 推送；异步监听按 `revision` / `updatedAt` 单调合流，防止已停止监听复活。
2. **动态显隐**：
   - `BotServicesView` 仅在 `connectorDescriptors.length > 0` 时渲染「平台服务」分组；
   - `BotInspectorPane` 仅渲染网关下发的连接器边界行及其能力开关；
   - `CreateBotCeremonyForm` 仅展示已连接连接器的授权徽标。
3. **跨端审批与安静打扰**：审批卡片优先消费服务端下发的 `presentation` 元数据（`provider`、`providerLabel`、`tone`、`icon`、`tagLabel`、`summaryFields`、`warnings`），`BotApprovalInbox` 动态按待办项生成筛选胶囊；`BotProgressStrip` 静默模式下仅在需要用户介入时轻浮单行提示。
