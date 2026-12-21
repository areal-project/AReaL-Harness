import type { MessagePair } from "../messages.js";

export const scopedSettingsMessages = {
  "settings.scoped.readOnlyNotice": {
    "zh-CN": "此项为只读视图，请在桌面应用或 CLI 中管理。",
    en: "Read-only in this window. Manage in the desktop app or CLI.",
  },
  "settings.scoped.taskFolderConfigured": { "zh-CN": "已配置", en: "Configured" },
  "settings.scoped.taskFolderDefault": { "zh-CN": "默认文件夹", en: "Default folder" },
  "settings.scoped.taskFolderHint": {
    "zh-CN": "点击窗口顶部栏的“Task folder…”按钮选择或更改无项目任务文件夹。",
    en: 'Use the "Task folder…" button in the Settings window toolbar to choose or change this folder.',
  },
  "settings.scoped.taskFolderReadOnlyHint": {
    "zh-CN": "无项目任务文件夹路径可在具备管理权限的桌面应用或 CLI 中配置。",
    en: "Configure the folder for tasks outside projects in the desktop app with manage access or via CLI.",
  },
  "settings.scoped.save": { "zh-CN": "保存", en: "Save" },
  "settings.scoped.saved": { "zh-CN": "已保存", en: "Saved" },
  "settings.scoped.refresh": { "zh-CN": "刷新", en: "Refresh" },
  "settings.scoped.loading": { "zh-CN": "加载中…", en: "Loading…" },
  "settings.scoped.noProjects": {
    "zh-CN": "当前来源尚未登记项目。",
    en: "No projects registered for this source.",
  },
  "settings.scoped.project": { "zh-CN": "项目", en: "Project" },
  "settings.scoped.plugins": { "zh-CN": "插件", en: "Plugins" },
  "settings.scoped.mcpServers": { "zh-CN": "MCP 服务", en: "MCP Servers" },
  "settings.scoped.skills": { "zh-CN": "Skills", en: "Skills" },
  "settings.scoped.emptyList": { "zh-CN": "暂无记录", en: "None" },
  "settings.scoped.pluginsManageHint": {
    "zh-CN": "插件安装、启停、导入与 MCP 配置修改请在桌面应用或 CLI 中完成。",
    en: "Install, toggle, import plugins, or edit MCP configuration in the desktop app or CLI.",
  },
  "settings.scoped.browserRuntimeTitle": {
    "zh-CN": "内置浏览器运行态",
    en: "Built-in browser runtime",
  },
  "settings.scoped.browserRuntimePhase": { "zh-CN": "运行阶段", en: "Runtime phase" },
  "settings.scoped.browserEffectiveMode": { "zh-CN": "有效模式", en: "Effective mode" },
  "settings.scoped.browserConfiguredMode": { "zh-CN": "配置模式", en: "Configured mode" },
  "settings.scoped.browserConfiguredInvalid": {
    "zh-CN": "配置损坏",
    en: "Invalid configuration",
  },
  "settings.scoped.browserDisabledInvalidHint": {
    "zh-CN": "启动配置损坏，内置 Agent 浏览器已禁用（不代表外部 MCP 已安装或启用）。",
    en: "Started with invalid browser config; built-in Agent browser tools are disabled (external MCP is not assumed installed or enabled).",
  },
  "settings.scoped.browserDisabledByConfigHint": {
    "zh-CN": "已按配置关闭内置 Agent 浏览器工具（不代表外部 MCP 已安装或启用）。",
    en: "Built-in Agent browser tools are disabled by configuration (external MCP is not assumed installed or enabled).",
  },
  "settings.scoped.browserManualPreviewAvailable": {
    "zh-CN": "人工 Chromium 预览仍可用。",
    en: "Manual Chromium preview remains available.",
  },
  "settings.scoped.browserRecoveryAction": {
    "zh-CN": "恢复建议：{action}",
    en: "Recovery action: {action}",
  },
  "settings.scoped.browserRestartRequired": {
    "zh-CN": "配置已更改，重启后台服务后生效。",
    en: "Restart the background service to apply browser provider changes.",
  },
  "settings.scoped.browserManageHint": {
    "zh-CN": "浏览器安装、导入与清理浏览数据由原生窗口或 CLI 管理。",
    en: "Browser installation, import, and browsing data cleanup are managed in the native app or CLI.",
  },
  "settings.scoped.worktreePrefixLabel": {
    "zh-CN": "默认分支前缀",
    en: "Default branch prefix",
  },
  "settings.scoped.worktreePrefixDesc": {
    "zh-CN": "新建工作树时自动拼接的分支前缀。",
    en: "Prefix applied to branches created for new worktrees.",
  },
  "settings.scoped.worktreeRootHint": {
    "zh-CN": "工作树根目录、环境脚本与删除操作请在桌面应用或 CLI 中管理。",
    en: "Worktree root directory, environment scripts, and deletion are managed in the desktop app or CLI.",
  },
  "settings.scoped.worktreeDefaultsTitle": {
    "zh-CN": "工作树偏好",
    en: "Worktree preferences",
  },
  "settings.scoped.worktreeListTitle": { "zh-CN": "工作树列表", en: "Worktrees" },
  "settings.scoped.hooksTitle": { "zh-CN": "Hooks", en: "Hooks" },
  "settings.scoped.hooksManageHint": {
    "zh-CN": "Hooks 涉及本机命令执行，仅支持只读查看；请在桌面应用或 CLI 中编辑。",
    en: "Hooks run local commands and are read-only here. Edit them in the desktop app or CLI.",
  },
  "settings.scoped.providersDefaultTitle": { "zh-CN": "默认模型", en: "Default model" },
  "settings.scoped.providersCatalogTitle": {
    "zh-CN": "已配置提供商",
    en: "Configured providers",
  },
  "settings.scoped.providersSetDefault": { "zh-CN": "设为默认", en: "Set default" },
  "settings.scoped.providersSetDefaultApply": {
    "zh-CN": "设为默认并应用",
    en: "Set default & apply",
  },
  "settings.scoped.providersManageHint": {
    "zh-CN": "API 密钥、端点连接测试、模型发现与凭据存储请在桌面应用或 CLI 中管理。",
    en: "Manage API keys, endpoints, model discovery, and credential storage in the desktop app or CLI.",
  },
  "settings.scoped.providersNoModels": {
    "zh-CN": "暂无可用模型",
    en: "No enabled models available",
  },
  "settings.scoped.providersModelCount": {
    "zh-CN": "{protocol} · {count} 个模型",
    en: "{protocol} · {count} models",
  },
  "settings.scoped.sessionReadOnlyTitle": {
    "zh-CN": "会话配置",
    en: "Session configuration",
  },
  "settings.scoped.sessionReadOnlyDesc": {
    "zh-CN": "会话级模型与权限配置请在主对话窗口或桌面应用中管理。",
    en: "Per-session model and permission settings are managed in the main conversation window or desktop app.",
  },
  "settings.scoped.cloudTitle": { "zh-CN": "云端", en: "Cloud" },
  "settings.scoped.cloudStatusLabel": { "zh-CN": "云端凭据", en: "Cloud token" },
  "settings.scoped.cloudConfigured": { "zh-CN": "已配置", en: "Configured" },
  "settings.scoped.cloudNotConfigured": { "zh-CN": "未配置", en: "Not configured" },
  "settings.scoped.cloudManageHint": {
    "zh-CN": "云端地址与令牌切换请在桌面应用或 CLI 中管理。",
    en: "Manage cloud endpoint and token in the desktop app or CLI.",
  },
  "settings.scoped.trajectoryState": { "zh-CN": "状态：{state}", en: "State: {state}" },
  "settings.scoped.trajectoryQueueTitle": { "zh-CN": "上传队列", en: "Upload queue" },
  "settings.scoped.trajectoryQueueSummary": {
    "zh-CN": "待上传 / 上传中 / 失败 / 已上传",
    en: "Pending / Uploading / Failed / Uploaded",
  },
  "settings.scoped.trajectoryRetry": {
    "zh-CN": "重试失败记录",
    en: "Retry failed uploads",
  },
  "settings.scoped.trajectoryManageHint": {
    "zh-CN": "轨迹目标地址与容量配置请在桌面应用或 CLI 中管理。",
    en: "Configure trajectory destination and storage limits in the desktop app or CLI.",
  },
  "settings.scoped.mobileStatusTitle": {
    "zh-CN": "远控与移动配对",
    en: "Remote control & mobile pairing",
  },
  "settings.scoped.mobileDevicesTitle": { "zh-CN": "已配对设备", en: "Paired devices" },
  "settings.scoped.mobileManageHint": {
    "zh-CN": "配对批准、权限调整与设备撤销请在桌面应用或 CLI 中完成。",
    en: "Approve, update, or revoke paired mobile devices in the desktop app or CLI.",
  },
  "settings.scoped.diagnosticsHostTitle": { "zh-CN": "后台服务状态", en: "Background service" },
  "settings.scoped.diagnosticsHostMeta": {
    "zh-CN": "版本 {version} · {instance}",
    en: "v{version} · {instance}",
  },
  "settings.scoped.diagnosticsProjectsTitle": {
    "zh-CN": "项目运行态",
    en: "Project runtimes",
  },
  "settings.scoped.diagnosticsProjectMeta": {
    "zh-CN": "对话 {turns} · 任务 {tasks} · 未决工具 {unresolved}",
    en: "turns {turns} · tasks {tasks} · unresolved {unresolved}",
  },
  "settings.scoped.diagnosticsManageHint": {
    "zh-CN": "后台服务空闲重启与停止操作由原生应用或 CLI 承载，不能在此窗口发起。",
    en: "Background service restart and stop actions are managed by the native app or CLI.",
  },
  "settings.scoped.versionTag": { "zh-CN": "版本 {version}", en: "v{version}" },
  "settings.scoped.enabled": { "zh-CN": "已启用", en: "Enabled" },
  "settings.scoped.disabled": { "zh-CN": "未启用", en: "Disabled" },
  "settings.scoped.connected": { "zh-CN": "已连接", en: "Connected" },
  "settings.scoped.disconnected": { "zh-CN": "未连接", en: "Disconnected" },
  "settings.scoped.busy": { "zh-CN": "忙碌", en: "Busy" },
  "settings.scoped.idle": { "zh-CN": "空闲", en: "Idle" },
  "settings.scoped.unknownOutcomeNotice": {
    "zh-CN": "上次保存尚未确认，已锁定以防重复提交，请重新检查状态。",
    en: "Previous save is unconfirmed and locked. Click Check status to verify.",
  },
  "settings.scoped.unknownStillPending": {
    "zh-CN": "原操作状态仍未确认，请稍后再次检查或刷新设置。",
    en: "The original request is still unconfirmed. Check again shortly or reload settings.",
  },
  "settings.scoped.unknownRejected": {
    "zh-CN": "原操作未通过校验，设置未发生更改。",
    en: "The original request was rejected; settings were not changed.",
  },
  "settings.scoped.unknownConfirmed": {
    "zh-CN": "已确认原操作结果并同步最新设置。",
    en: "Original request confirmed and latest settings synced.",
  },
  "settings.scoped.checkOriginalStatus": { "zh-CN": "重新检查状态", en: "Check status" },
  "settings.scoped.checkingStatus": { "zh-CN": "检查中…", en: "Checking…" },
  "settings.scoped.sectionUnavailable": {
    "zh-CN": "此项目下暂无法读取该列表。",
    en: "Unable to load this list for the selected project.",
  },
  "settings.scoped.sessionTargetLabel": { "zh-CN": "会话", en: "Conversation" },
  "settings.scoped.sessionNoTarget": {
    "zh-CN": "当前无可检查的会话目标；请在主对话窗口打开会话后查看或配置。",
    en: "No conversation target available to inspect. Open a conversation in the main window to view or configure it.",
  },
  "settings.scoped.sessionInspectUnavailable": {
    "zh-CN": "当前无法读取该会话配置。",
    en: "Unable to inspect configuration for this conversation.",
  },
  "settings.scoped.sessionModelLabel": { "zh-CN": "当前模型", en: "Current model" },
  "settings.scoped.sessionPermissionLabel": { "zh-CN": "权限模式", en: "Permission preset" },
  "settings.scoped.sessionReadOnlyMode": { "zh-CN": "只读会话", en: "Read-only session" },
  "settings.scoped.labsEmptyTitle": { "zh-CN": "实验室功能", en: "Experimental features" },
  "settings.scoped.labsEmptyDesc": {
    "zh-CN": "此窗口无实验性选项，请在桌面应用中管理实验功能。",
    en: "No experimental options apply here. Manage them in the desktop app.",
  },
  "settings.scoped.openInChat": { "zh-CN": "在对话中打开", en: "Open in chat" },
  "settings.scoped.taskRunItem": { "zh-CN": "查看运行 {id}", en: "Open run {id}" },
  "settings.scoped.taskInspectorTitle": { "zh-CN": "任务详情", en: "Task details" },
  "settings.scoped.taskInspectorRun": {
    "zh-CN": "已选运行：{id}",
    en: "Selected run: {id}",
  },
  "settings.scoped.taskInspectorRunsSummary": {
    "zh-CN": "累计运行 {count} 次 · 最近运行：{id}",
    en: "{count} runs recorded · Latest run: {id}",
  },
  "settings.scoped.taskInspectorNoRunsYet": {
    "zh-CN": "暂无执行记录",
    en: "No runs recorded yet",
  },
} satisfies Record<string, MessagePair>;
