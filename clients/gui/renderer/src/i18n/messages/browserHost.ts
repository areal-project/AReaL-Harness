export const browserHostMessages = {
  "browserRuntime.mirror": {
    "zh-CN": "HTTPS 镜像目录（可选）",
    en: "HTTPS mirror directory (optional)",
  },
  "browserRuntime.automatic": { "zh-CN": "自动准备浏览器", en: "Prepare browser automatically" },
  "browserRuntime.automaticHint": {
    "zh-CN": "启动后在后台下载缺少的浏览器组件。",
    en: "Download missing browser files in the background after startup.",
  },
  "browserRuntime.disabled": {
    "zh-CN": "当前启动配置已关闭后台下载。",
    en: "Background downloads are disabled for this launch.",
  },
  "browserRuntime.retry": { "zh-CN": "重试下载", en: "Retry download" },
  "browserRuntime.verifying": {
    "zh-CN": "正在验证并安装浏览器…",
    en: "Verifying and installing the browser…",
  },
  "browserRuntime.queued": {
    "zh-CN": "浏览器启动后将打开已提交的网址。",
    en: "The submitted address will open when the browser starts.",
  },
  "browserRuntime.invalidAddress": {
    "zh-CN": "网址无效。已保留输入，请修改后再按回车。",
    en: "Invalid address. Edit the saved text and press Enter again.",
  },
  "browserRuntime.opening": {
    "zh-CN": "正在启动浏览器页面…",
    en: "Starting browser page…",
  },
  "browserRuntime.openingSlow": {
    "zh-CN": "启动时间比预期略长，可继续等待、重试或关闭面板。",
    en: "Starting is taking longer than expected. Keep waiting, retry, or close this panel.",
  },
  "browserRuntime.retryOpen": {
    "zh-CN": "重试打开",
    en: "Retry opening",
  },
  "browserRuntime.cancelOpen": {
    "zh-CN": "关闭面板",
    en: "Close panel",
  },
  "browserRuntime.title": { "zh-CN": "浏览器运行时", en: "Browser runtime" },
  "browserRuntime.ready": { "zh-CN": "浏览器已安装 {version}", en: "Browser installed {version}" },
  "browserRuntime.schedule": {
    "zh-CN": "有定时任务。如需使用浏览器，请提前安装。",
    en: "Scheduled tasks are enabled. Install before any task needs the browser.",
  },
  "browserRuntime.version": {
    "zh-CN": "{version} · {size} MiB · {digest}",
    en: "{version} · {size} MiB · {digest}",
  },
  "browserRuntime.sizes": {
    "zh-CN": "首次使用需下载约 {download} MiB，安装后约占 {installed} MiB。",
    en: "First use requires about {download} MiB to download and {installed} MiB on disk.",
  },
  "browserRuntime.install": { "zh-CN": "下载并安装", en: "Download and install" },
  "browserRuntime.import": { "zh-CN": "离线导入已签名介质", en: "Import signed media offline" },
  "browserRuntime.verify": { "zh-CN": "验证并导入", en: "Verify and import" },
  "browserRuntime.archive": { "zh-CN": "安装包完整路径", en: "Full archive path" },
  "browserRuntime.descriptor": {
    "zh-CN": "签名描述文件完整路径",
    en: "Full signed descriptor path",
  },
  "browserRuntime.back": { "zh-CN": "返回", en: "Back" },
  "browserRuntime.cancel": { "zh-CN": "暂不安装", en: "Cancel" },
  "browserRuntime.stop": { "zh-CN": "取消安装", en: "Cancel installation" },
  "browserRuntime.checking": { "zh-CN": "正在检查浏览器…", en: "Checking browser…" },
  "browserRuntime.installing": {
    "zh-CN": "正在安装 · {percent}% · 已读取 {received} / {total} MiB",
    en: "Installing · {percent}% · {received} of {total} MiB received",
  },
  "browserRuntime.error": {
    "zh-CN": "浏览器暂不可用。聊天已保留，请检查安装包或网络后重试。",
    en: "Browser unavailable. Chats are safe. Check the media or connection and retry.",
  },
  "browserRuntime.refresh": { "zh-CN": "刷新状态", en: "Refresh status" },
  "browserRuntime.restart": {
    "zh-CN": "请重启应用后再打开浏览器。",
    en: "Restart the app before opening the browser.",
  },
  "browserRuntime.unsupportedBuild": {
    "zh-CN": "此版本不支持安装浏览器，请换用含浏览器运行时的版本。",
    en: "This build cannot install a browser. Use a build that includes the browser runtime.",
  },
  "browserRuntime.readOnly": {
    "zh-CN": "当前连接没有安装权限，请联系本机管理员。",
    en: "This connection cannot install a browser. Ask the administrator of this computer.",
  },
  "browserRuntime.prune": { "zh-CN": "清理未使用的旧版本", en: "Remove unused older versions" },
  "browserHost.projectFolder": { "zh-CN": "项目文件夹完整路径", en: "Full project folder path" },
  "browserHost.fullPath": {
    "zh-CN": "请输入项目文件夹的完整路径。",
    en: "Enter the full path to the project folder.",
  },
  "browserHost.openFailed": {
    "zh-CN": "无法打开项目。请检查文件夹路径和访问权限。",
    en: "Couldn’t open the project. Check the folder path and access permissions.",
  },
  "browserHost.fullAccess": {
    "zh-CN": "如需提交、审批和管理所有项目，在命令末尾添加 {scope}。",
    en: "To submit, approve, and manage across all projects, append {scope} to the command.",
  },
  "browserHost.pairingTitle": {
    "zh-CN": "批准此浏览器",
    en: "Approve this browser",
  },
  "browserHost.pairingHelp": {
    "zh-CN": "在本机运行命令，仅批准你打开的浏览器请求，只授予查看权限。",
    en: "Only approve the request shown in the browser you opened. Run the command below on this computer. This grants read-only access.",
  },
  "browserHost.fingerprint": {
    "zh-CN": "设备指纹",
    en: "Device fingerprint",
  },
  "browserHost.checkApproval": {
    "zh-CN": "检查批准状态",
    en: "Check approval",
  },
  "browserHost.expired": {
    "zh-CN": "批准请求已过期，请重新发起请求。",
    en: "The approval request expired. Start a new request to continue.",
  },
  "browserHost.unavailable": {
    "zh-CN": "浏览器认证不可用。请确认后台服务正在运行后重试。",
    en: "Browser authentication is unavailable. Check that the background service is running, then retry.",
  },
  "browserHost.retry": {
    "zh-CN": "重试",
    en: "Retry",
  },
  "browserHost.approveCommand": {
    "zh-CN": "areal host web approve {requestId}",
    en: "areal host web approve {requestId}",
  },
  "hostRead.status": {
    "zh-CN": "服务状态：{status}",
    en: "Service status: {status}",
  },
  "hostRead.state.ready": { "zh-CN": "已连接", en: "Connected" },
  "hostRead.state.degraded": {
    "zh-CN": "已连接，部分功能暂不可用，请检查配置后重试",
    en: "Connected, but some features are unavailable. Check your configuration and try again.",
  },
  "hostRead.state.running": { "zh-CN": "运行中", en: "Running" },
  "hostRead.state.connecting": { "zh-CN": "连接中", en: "Connecting" },
  "hostRead.state.reconnecting": { "zh-CN": "重新连接中", en: "Reconnecting" },
  "hostRead.state.stale": { "zh-CN": "等待刷新", en: "Awaiting refresh" },
  "hostRead.state.unavailable": { "zh-CN": "不可用", en: "Unavailable" },
  "hostRead.state.closed": { "zh-CN": "已断开", en: "Disconnected" },
  "hostRead.state.unknown": { "zh-CN": "未知", en: "Unknown" },
};
