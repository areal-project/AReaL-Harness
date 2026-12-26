// @ts-check
"use strict";

/** @type {'zh-CN'|'en'} */
let locale = "zh-CN";
/** @typedef {{count?:unknown,value?:unknown,origin?:unknown,pid?:unknown}} NativeValues */
/** @satisfies {Record<string,Record<'zh-CN'|'en',string|((values:NativeValues)=>string)>>} */
const nativeMessages = {
  "update.busy": {
    "zh-CN": "还有任务或操作在进行，请在完成后重启安装。",
    en: "Work is in progress. Restart to install once it finishes.",
  },
  "update.blocked": {
    "zh-CN": "请核对当前任务和安装状态，再重试安装。",
    en: "Check your tasks and installation status before retrying.",
  },
  "update.stopUnknown": {
    "zh-CN": "尚未确认工作是否停止。请在高级诊断中核对原操作，再重新打开应用。",
    en: "It’s unclear whether work stopped. Check the original action in Advanced diagnostics before reopening the app.",
  },
  "update.stageUnconfirmed": {
    "zh-CN": "安装结果待确认，后台任务可能仍在运行。请在重新打开应用后检查版本，勿重复安装。",
    en: "Installation is unconfirmed. Background work may still be running. Check the version when the app reopens and avoid repeating the installation.",
  },
  "update.stageFailed": {
    "zh-CN":
      "已停止当前工作，安装结果待确认。请退出并重新打开应用检查版本。如果应用自动重启，请勿重复打开。",
    en: "Work has stopped. The installation result is unconfirmed. Quit and check the version when the app reopens. Open it manually only if it does not restart.",
  },
  "update.diskVersion": {
    "zh-CN": ({ value }) => `当前磁盘版本为 ${value}。`,
    en: ({ value }) => `Installed version: ${value}.`,
  },
  "update.prepareTimeout": {
    "zh-CN": "原生更新准备超时，安装可能仍在进行。",
    en: "Update preparation timed out. Installation may still be in progress.",
  },
  "update.exitTimeout": { "zh-CN": "应用未能按时退出。", en: "The app did not quit in time." },
  "update.incomplete": { "zh-CN": "更新安装尚未完成", en: "Update installation is incomplete" },
  "update.busyTitle": {
    "zh-CN": "停止正在进行的工作并更新？",
    en: "Stop work in progress and update?",
  },
  "update.postpone": { "zh-CN": "稍后再说", en: "Later" },
  "update.stopAndInstall": { "zh-CN": "停止任务并立即更新", en: "Stop tasks and update now" },
  "update.later": { "zh-CN": "稍后", en: "Later" },
  "update.reopenLater": { "zh-CN": "稍后重开", en: "Reopen later" },
  "update.blockedTitle": { "zh-CN": "暂时无法继续安装", en: "Installation is on hold" },
  "update.reviewInstall": { "zh-CN": "查看安装选项", en: "Review install options" },
  "host.keepRunningAndReturn": { "zh-CN": "暂不停止，返回应用", en: "Keep running" },
  "recovery.creationNotAdmitted": {
    "zh-CN": "Core 已确认原会话创建未受理，草稿已保留。",
    en: "Core confirmed that the original conversation creation was not admitted. Your draft is retained.",
  },
  "common.cancel": { "zh-CN": "取消", en: "Cancel" },
  "common.back": { "zh-CN": "返回", en: "Back" },
  "common.quit": { "zh-CN": "退出", en: "Quit" },
  "quit.question": { "zh-CN": "退出 AReaL Harness？", en: "Quit AReaL Harness?" },
  "quit.returnToApp": { "zh-CN": "返回应用", en: "Return to app" },
  "quit.cleanupIncomplete": {
    "zh-CN": "应用尚未完成退出准备，请稍后重试。",
    en: "The app has not finished preparing to quit. Try again shortly.",
  },
  "quit.failed": { "zh-CN": "退出 AReaL Harness 时出错", en: "Failed to quit AReaL Harness" },
  "quit.wait": { "zh-CN": "继续等待", en: "Keep Waiting" },
  "quit.discard": { "zh-CN": "放弃未保存修改并退出", en: "Discard Changes and Quit" },
  "quit.delayed": { "zh-CN": "退出准备尚未完成", en: "The app is still preparing to quit" },
  "quit.delayedDetail": {
    "zh-CN": "现在退出会丢失未保存的修改，后台任务可能继续运行。",
    en: "Quitting now discards unsaved changes. Background tasks may keep running.",
  },
  "quit.unresponsive": { "zh-CN": "界面暂时无响应", en: "The window is not responding" },
  "quit.noResponse": {
    "zh-CN": "界面未能响应退出确认",
    en: "The window could not confirm whether to quit",
  },
  "quit.draftDetail": {
    "zh-CN": "无法核对未保存的修改。可以继续等待，或放弃修改并退出。",
    en: "Unsaved changes could not be checked. Keep waiting or discard changes and quit.",
  },
  "quit.forceQuestion": {
    "zh-CN": "后台仍有资源未完成停止，要强制退出应用吗？",
    en: "Some background resources did not finish stopping. Force quit anyway?",
  },
  "quit.forceDetail": {
    "zh-CN": "强制退出会直接关闭当前应用托管的后台进程；历史与草稿已保留。",
    en: "Force quitting terminates the app-managed background process. History and drafts are retained.",
  },
  "quit.forceConfirm": { "zh-CN": "强制退出", en: "Force quit" },
  "host.notReady": {
    "zh-CN": "后台服务尚未就绪，请稍后重试。",
    en: "The background service is not ready yet. Please try again shortly.",
  },
  "host.takeoverQuestion": {
    "zh-CN": "现有后台服务无法空闲退出。停止服务并启动桌面？正在进行的工作可能会中断。",
    en: "The existing service cannot stop while busy. Stop it and launch Desktop? This may interrupt work.",
  },
  "host.takeoverConfirm": { "zh-CN": "停止并启动桌面", en: "Stop & Launch Desktop" },
  "host.takeoverBlocked": {
    "zh-CN": ({ pid }) =>
      `已有旧版或独立的后台进程（PID ${pid}）拒绝停止，请先结束该进程后再点击重新连接。`,
    en: ({ pid }) =>
      `An existing background service (PID ${pid}) refused to stop. Stop that process, then click Reconnect.`,
  },
  "host.identityChanged": {
    "zh-CN": "后台服务已更换。请点击重新连接，核对当前服务后再试。",
    en: "The background service changed. Click Reconnect to check the current service and retry.",
  },
  "host.takeoverCanceled": {
    "zh-CN": "已取消接管现有后台进程，点击重新连接可重试。",
    en: "Canceled taking over the existing background service. Click Reconnect to try again.",
  },
  "host.stopAndQuit": { "zh-CN": "停止任务并退出", en: "Stop tasks and quit" },
  "host.stopAndQuitMenu": {
    "zh-CN": "退出并停止后台服务…",
    en: "Quit and Stop Background Service…",
  },
  "host.version": { "zh-CN": "后台版本", en: "Service version" },
  "host.versionPending": { "zh-CN": "后台版本待确认", en: "Service version unconfirmed" },
  "host.originalOwner": {
    "zh-CN": "后台受旧版桌面控制，原应用退出时会停止",
    en: "An earlier desktop app controls this service. The service stops when that app quits.",
  },
  "host.restartUpgrade": { "zh-CN": "重启后台并升级至", en: "Restart and upgrade service to" },
  "host.restart": { "zh-CN": "重启后台", en: "Restart service" },
  "host.stopQuestion": { "zh-CN": "停止所有项目的任务？", en: "Stop work in all projects?" },
  "host.stopImpact": {
    "zh-CN":
      "此实例中所有项目的运行任务和对话都将中断，包括从终端启动的工作。历史和待发送输入会保留。",
    en: "Running tasks and conversations in all projects on this instance will be interrupted, including work started from a terminal. History and queued input are retained.",
  },
  "host.tasks": {
    "zh-CN": ({ count }) => `${count} 个任务正在运行`,
    en: ({ count }) => `${count} ${count === 1 ? "task is" : "tasks are"} running`,
  },
  "host.turns": {
    "zh-CN": ({ count }) => `${count} 个对话轮次正在运行`,
    en: ({ count }) => `${count} conversation ${count === 1 ? "turn is" : "turns are"} running`,
  },
  "host.idle": { "zh-CN": "当前空闲", en: "Currently idle" },
  "host.active": { "zh-CN": "仍有工作在进行", en: "Work is in progress" },
  "host.unknown": { "zh-CN": "暂时无法核查任务状态", en: "Task status unavailable" },
  "host.unknownWithTasks": {
    "zh-CN": ({ count }) => `至少有 ${count} 个运行中的任务，部分状态未知`,
    en: ({ count }) => `At least ${count} running tasks, some status unknown`,
  },
  "quit.interfaceDetail": {
    "zh-CN": "退出将关闭当前应用界面。历史与草稿保留。",
    en: "Quitting closes the current application interface. History and drafts are retained.",
  },
  "quit.backendDetail": {
    "zh-CN": "退出后，应用后台将关闭。历史与草稿保留。",
    en: "Quitting stops the application backend. History and drafts are retained.",
  },
  "quit.unavailableWarning": {
    "zh-CN": "部分工作区的任务状态暂时无法读取，退出可能中断其中的工作。\n\n",
    en: "Task status is temporarily unavailable for some workspaces. Quitting may interrupt their work.\n\n",
  },
  "quit.activeDetail": {
    "zh-CN": "正在运行的对话和任务将中断。应用关闭期间，定时任务不会运行，手机连接也将断开。",
    en: "Running conversations and tasks will be interrupted. Scheduled tasks will not run while the application is closed, and mobile connections will disconnect.",
  },
  "lifecycle.preparing": {
    "zh-CN": "界面仍在准备，请稍后退出",
    en: "The interface is still preparing. Please try quitting again shortly.",
  },
  "lifecycle.foreignOwner": {
    "zh-CN": "原后台属于其他应用会话，请先从其原入口安全退出，再重试安装",
    en: "The original backend belongs to another application session. Quit safely from its original interface before retrying installation.",
  },
  "lifecycle.stopIncomplete": {
    "zh-CN": "应用后台停止尚未完成，请检查原请求与阻塞事项。",
    en: "The application backend has not finished stopping. Check the original request and blockers.",
  },
  "lifecycle.confirmationRequired": {
    "zh-CN": "退出应用或取消后台任务需要原生确认",
    en: "Quitting the application or canceling background tasks requires native confirmation.",
  },
  "lifecycle.cancelQuestion": { "zh-CN": "确认取消后台任务？", en: "Cancel background tasks?" },
  "lifecycle.cancelImpact": {
    "zh-CN": "将取消所列工作区后台的活动执行，并暂停目标。未完成的资源清理仍可能阻止退出。\n\n",
    en: "Active executions in the listed workspaces will be canceled and goals paused. Unfinished resource cleanup may still block quitting.\n\n",
  },
  "lifecycle.stopImpact": {
    "zh-CN": "退出应用会停止定时安排触发并断开手机连接。安排定义、待发送输入和历史保留。\n",
    en: "Quitting stops scheduled triggers and disconnects mobile connections. Schedule definitions, pending inputs and history are retained.\n",
  },
  "lifecycle.cancelAndStop": { "zh-CN": "取消任务并停止", en: "Cancel tasks and stop" },
  "lifecycle.activeWork": {
    "zh-CN": "仍有任务或操作在进行，请核对任务状态。",
    en: "Work is still in progress. Check task status.",
  },
  "lifecycle.installCanceled": {
    "zh-CN": "应用退出已取消，更新尚未安装",
    en: "Application quit was canceled. The update has not been installed.",
  },
  "diagnostics.exportTitle": { "zh-CN": "导出诊断包", en: "Export diagnostics" },
  "diagnostics.saveFailed": {
    "zh-CN": "诊断包保存失败，请选择其他位置后重试。",
    en: "Could not save diagnostics. Choose another location and try again.",
  },
  "diagnostics.saveFailedTitle": { "zh-CN": "诊断包保存失败", en: "Could not save diagnostics" },
  "diagnostics.retryLocation": {
    "zh-CN": "请选择其他位置后重试。",
    en: "Choose another location and try again.",
  },
  "boundary.untrustedSender": {
    "zh-CN": "拒绝非主视图请求",
    en: "Requests from outside the main view are not allowed.",
  },
  "boundary.quitting": {
    "zh-CN": "应用正在退出或安装更新",
    en: "The application is quitting or installing an update.",
  },
  "browser.frameTitle": {
    "zh-CN": "授权当前页面的嵌入站点",
    en: "Authorize an embedded site for this page",
  },
  "browser.developmentTitle": { "zh-CN": "允许本地开发站点", en: "Allow a local development site" },
  "browser.frameDetail": {
    "zh-CN":
      "仅当前 Human 页面有效，不授权 Agent。确认后需明确重载，未保存的页面状态可能丢失。截图检查失败不生成图片；撤销、文档变化、关闭预览或切换页面将关闭此页面；标注时临时隐藏除外。",
    en: "Applies only to the current Human page and does not authorize the Agent. Explicitly reload after confirming; unsaved page state may be lost. No image is produced if screenshot checks fail. Revocation, document changes, closing the preview or switching pages closes this page, except when temporarily hidden for annotation.",
  },
  "browser.developmentDetail": {
    "zh-CN":
      "仅授权当前工作区访问此精确地址；关闭工作区或重启后需要重新授权。共享登录数据独立保留。",
    en: "Authorizes this exact address for the current workspace. Authorize again after closing the workspace or restarting. Shared login data is retained separately.",
  },
  "browser.allowFrame": { "zh-CN": "仅当前页面允许", en: "Allow for this page only" },
  "browser.allowWorkspace": { "zh-CN": "仅此工作区允许", en: "Allow for this workspace only" },
  "browser.previewUnavailable": { "zh-CN": "预览不可用", en: "Preview unavailable" },
  "browser.selectTask": { "zh-CN": "请选择有效任务", en: "Select a valid task." },
  "browser.windowClosed": {
    "zh-CN": "窗口已关闭，无法打开浏览页面",
    en: "The window is closed. A browser page cannot be opened.",
  },
  "browser.claimExpired": {
    "zh-CN": "浏览页面已换代，请重新认领",
    en: "The browser page has changed. Claim it again.",
  },
  "recovery.attention": { "zh-CN": "定时安排需要核对", en: "Scheduled arrangements need review" },
  "recovery.attentionDetail": {
    "zh-CN": "\n\n可打开原任务核对安排。应用不会恢复已暂停的 Run 或自动重发未知操作。",
    en: "\n\nOpen the original task to review its arrangements. The application will not resume paused Runs or automatically resend operations with unknown outcomes.",
  },
  "recovery.review": { "zh-CN": "打开应用后核对", en: "Review in the application" },
  "gui.notBuilt": {
    "zh-CN": "GUI 未构建，请先执行 make gui-build",
    en: "The GUI has not been built. Run make gui-build first.",
  },
  "gui.unknownTheme": { "zh-CN": "未知主题", en: "Unknown theme" },
  "gui.startupFailed": { "zh-CN": "AReaL 启动失败", en: "AReaL failed to start" },
  "prerequisite.title": {
    "zh-CN": "需要 macOS Command Line Tools",
    en: "macOS Command Line Tools required",
  },
  "prerequisite.detail": {
    "zh-CN":
      "AReaL 需要 Command Line Tools 提供的系统 Python 才能启动后台。安装或修复 Command Line Tools 后，点击重新检测。",
    en: "AReaL needs the system Python supplied by Command Line Tools to start its backend. Install or repair Command Line Tools, then check again.",
  },
  "prerequisite.install": { "zh-CN": "安装 Command Line Tools", en: "Install Command Line Tools" },
  "prerequisite.retry": { "zh-CN": "重新检测", en: "Check again" },
  "prerequisite.requested": {
    "zh-CN": "已请求打开 macOS 安装器。安装完成后，点击重新检测。",
    en: "The macOS installer was requested. After installation finishes, check again.",
  },
  "prerequisite.installFailed": {
    "zh-CN":
      "无法打开安装器。请在终端运行 xcode-select --install；若工具已安装，请修复当前的开发工具选择后重新检测。",
    en: "Could not open the installer. Run xcode-select --install in Terminal. If the tools are installed, repair the selected developer tools, then check again.",
  },
  "prerequisite.installUnavailable": {
    "zh-CN": "此安装操作仅适用于 macOS。",
    en: "This installation action is available only on macOS.",
  },
  "prerequisite.undeclared": {
    "zh-CN": "安装包未声明 macOS 系统 Python 依赖，请重新安装完整的 AReaL 应用。",
    en: "The bundle does not declare its macOS system Python prerequisite. Reinstall the complete AReaL application.",
  },
  "picker.project": { "zh-CN": "打开项目", en: "Open project" },
  "picker.taskDirectory": { "zh-CN": "选择工作目录", en: "Choose working directory" },
  "picker.projectlessDirectory": {
    "zh-CN": "选择无项目任务文件夹",
    en: "Choose projectless task folder",
  },
  "picker.existingDirectory": { "zh-CN": "请选择现有文件夹", en: "Select an existing folder." },
  "auth.unsupportedUrl": { "zh-CN": "不支持的认证 URL", en: "Unsupported authentication URL" },
  "auth.openFailed": {
    "zh-CN": "无法打开认证页面，请核对认证状态后重试",
    en: "Could not open the authentication page. Check authentication status and try again.",
  },
  "auth.chatgptOpenFailed": {
    "zh-CN": "无法打开浏览器，请重试 ChatGPT 登录",
    en: "Could not open the browser. Retry ChatGPT sign-in.",
  },
  "browser.frameQuestion": {
    "zh-CN": ({ origin }) => `允许当前页面嵌入 ${origin} 并在人工标注时检查其隐私？`,
    en: ({ origin }) =>
      `Allow this page to embed ${origin} and inspect its privacy during human annotation?`,
  },
  "browser.developmentQuestion": {
    "zh-CN": ({ origin }) => `允许此浏览工作区访问 ${origin}？`,
    en: ({ origin }) => `Allow this browser workspace to access ${origin}?`,
  },
  "lifecycle.mobileConnections": {
    "zh-CN": ({ count }) => `手机入口已启用，当前连接 ${count}。\n`,
    en: ({ count }) => `Mobile access is enabled with ${count} current connections.\n`,
  },
  "lifecycle.activeThread": {
    "zh-CN": ({ value }) => `正在执行的会话：${value}`,
    en: ({ value }) => `Running conversation: ${value}`,
  },
  "lifecycle.goal": {
    "zh-CN": ({ value }) => `持续目标：${value}`,
    en: ({ value }) => `Ongoing goal: ${value}`,
  },
  "lifecycle.task": {
    "zh-CN": ({ value }) => `任务：${value}`,
    en: ({ value }) => `Task: ${value}`,
  },
  "lifecycle.resource": {
    "zh-CN": ({ value }) => `未清理资源：${value}`,
    en: ({ value }) => `Unreleased resource: ${value}`,
  },
};

/** @param {unknown} value */
function setNativeLocale(value) {
  if (value === "zh-CN" || value === "en") locale = value;
}
/** @param {keyof typeof nativeMessages} id @param {NativeValues} [values] */
function nativeText(id, values) {
  const message = nativeMessages[id][locale];
  if (typeof message !== "function") return message;
  if (values === undefined) throw new TypeError("Native message requires values");
  return message(values);
}
module.exports = { setNativeLocale, nativeText, nativeMessages };
