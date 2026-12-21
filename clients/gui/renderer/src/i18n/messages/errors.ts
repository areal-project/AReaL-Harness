// 错误码对应的用户文案。只写一次：发生了什么、工作有没有受影响、现在能做什么。
// 登记与动作见 renderer/src/errors/errorCopy.ts。
export const errorMessages = {
  "errors.previousRun": {
    "zh-CN": "项目暂打不开。历史和草稿已保留，请先确认原任务是否停止。",
    en: "The previous run is unconfirmed. Check its stop status before opening the project. History and drafts are saved.",
  },
  "errors.updateRequired": {
    "zh-CN": "历史和草稿已保留，请重新连接以更新服务并打开对话。",
    en: "Reconnect to update the service and open this conversation. History and drafts are saved.",
  },
  "errors.restoring": {
    "zh-CN": "连接恢复尚未完成，历史和草稿已保留。请查看连接详情，确认恢复进度。",
    en: "Recovery is still in progress. Check connection details. History and drafts are saved.",
  },
  "errors.projectStarting": {
    "zh-CN": "项目仍在启动中，请稍后重试加载。",
    en: "The project is starting. Try loading it again shortly.",
  },
  "errors.draftWaiting": {
    "zh-CN": "项目启动尚未完成，消息尚未提交，草稿已保留。",
    en: "The project is starting. Your message was not submitted. Your draft is saved.",
  },
  "errors.historyRange": {
    "zh-CN": "对话内容超过当前加载范围，暂时无法完整显示。请重试或查看详情。",
    en: "This conversation is too large to load in full. Check the details.",
  },
  "errors.checkCredentials": {
    "zh-CN": "无法完成操作，请检查模型服务的登录或凭据设置后重试。",
    en: "Check your model provider sign-in or credentials.",
  },
  "errors.checkPermissions": {
    "zh-CN": "当前权限不允许此操作，请检查权限设置后重试。",
    en: "You don’t have permission for this action. Check your permission settings.",
  },
  "errors.checkConfiguration": {
    "zh-CN": "当前配置不可用，请检查会话或模型配置后重试。",
    en: "The current configuration is unavailable. Check session or model settings.",
  },
  "errors.reloadConnected": {
    "zh-CN": "暂时无法加载对话。连接恢复后可重新加载，历史和草稿已保留。",
    en: "Reload this conversation once you’re connected. History and drafts are saved.",
  },
  "errors.loadSettings": {
    "zh-CN": "加载对话需要处理，请检查相关设置或查看详情。",
    en: "Check your settings to load this conversation.",
  },
  "errors.checkResult": {
    "zh-CN": "此操作需要处理，请检查相关设置或操作结果后重试。",
    en: "Check the operation status before continuing.",
  },
  "errors.loadDetails": {
    "zh-CN": "暂时无法加载这段对话，请查看详情。",
    en: "This conversation couldn’t load. Check the details.",
  },
  "errors.inputSaved": {
    "zh-CN": "请求未被接受，输入已保留，请在连接恢复后重试。",
    en: "Your request wasn’t accepted. Your input is saved. Try again after reconnecting.",
  },
  "errors.originalResult": {
    "zh-CN": "暂时无法完成操作，请检查原操作结果后继续。",
    en: "Check the original request status before continuing.",
  },
  "errors.fileSaveAs": {
    "zh-CN": "无法另存文件，请检查来源文件与所选位置后重试",
    en: "Check the source file and destination, then try saving again.",
  },
  "errors.unknownStatus": { "zh-CN": "状态待确认", en: "Status unconfirmed" },
  "errors.modelUnavailable": { "zh-CN": "模型暂不可用", en: "Model unavailable" },
  "errors.missingKey": { "zh-CN": "缺少 API Key", en: "API key missing" },
  "errors.redacted": { "zh-CN": "已隐藏敏感信息", en: "Sensitive information hidden" },
  "errors.DESKTOP_HANDOFF_CAPABILITY": {
    "zh-CN": "当前后台需要用原版本安全停止，然后才能打开新版应用。",
    en: "Stop the running background service with its original app, then open the new version.",
  },
  "errors.DESKTOP_HANDOFF_DEADLINE": {
    "zh-CN": "等待后台超时。请检查原操作的进度。",
    en: "The background service timed out. Check the progress of the original operation.",
  },
  "errors.DESKTOP_HANDOFF_DOWNGRADE": {
    "zh-CN": "后台正在使用更新的版本，请打开新版应用。",
    en: "The background service is running a newer version. Open the newer app.",
  },
  "errors.DESKTOP_HANDOFF_LOCKED": {
    "zh-CN": "另一项后台操作正在保存，请稍后刷新。",
    en: "Another background operation is saving its state. Refresh shortly.",
  },
  "errors.DESKTOP_HANDOFF_START_FAILED": {
    "zh-CN": "后台启动失败。请查看诊断详情。",
    en: "The background service could not start. Check the diagnostic details.",
  },
  "errors.DESKTOP_HANDOFF_PRECONDITION": {
    "zh-CN": "无法核实后台更新条件。请查看诊断详情。",
    en: "The app could not verify that the background service is ready to update. Check the diagnostic details.",
  },
  "errors.HOST_IDENTITY_CHANGED": {
    "zh-CN": "确认期间后台已更换，请刷新后重新确认。",
    en: "The background service changed during confirmation. Refresh and confirm again.",
  },
  "errors.HOST_STOP_UNSETTLED": {
    "zh-CN": "上一次停止尚未确认，请检查原操作的进度。",
    en: "The previous stop is unconfirmed. Check the progress of the original operation.",
  },
  "errors.HOST_STOP_IN_PROGRESS": {
    "zh-CN": "后台正在停止，请稍后刷新。",
    en: "The background service is stopping. Refresh shortly.",
  },
  "errors.generic": {
    "zh-CN": "操作没有完成，请重试。",
    en: "That didn't work. Please try again.",
  },
  "errors.CLOUD_ACCOUNT_UNRESOLVED": {
    "zh-CN": "原 Cloud 凭据仍在 cloud.json。请确认原文件内容并将其归档，然后重新配置。",
    en: "Review and archive the original cloud.json credential file before configuring Cloud.",
  },
  "errors.SOURCE_CHANGED": {
    "zh-CN": "来源已变化。请刷新后重试。",
    en: "The source has changed. Refresh and try again.",
  },
  "errors.FORBIDDEN": {
    "zh-CN": "这台设备没有权限做这个操作。请在桌面应用“手机连接”设置里允许它。",
    en: "This device isn't allowed to do that. Allow it again in the desktop app under Mobile connection.",
  },
  "errors.GRANT_CHANGED": {
    "zh-CN": "这台设备的权限刚刚有变化，请刷新后再试。",
    en: "This device's permissions just changed. Refresh and try again.",
  },
  "errors.CAPABILITY_UNAVAILABLE": {
    "zh-CN": "部分功能暂不可用，请检查桌面应用配置后重试。",
    en: "Some features are unavailable. Check your desktop app configuration and try again.",
  },
  "errors.CORE_UNAVAILABLE": {
    "zh-CN": "项目暂时没有响应。你的内容已保留，请稍后重试。",
    en: "The project isn't responding right now. Your work is kept. Try again in a moment.",
  },
  "errors.CORE_CONNECTION_TIMEOUT": {
    "zh-CN": "连接项目耗时过长。你的内容已保留，请稍后重试。",
    en: "Connecting to the project timed out. Your work is kept. Try again in a moment.",
  },
  "errors.CORE_EXPLICITLY_STOPPED": {
    "zh-CN": "项目已手动停止。历史内容已保留，恢复项目后可继续操作。",
    en: "This project was stopped manually. History is kept; resume the project to continue.",
  },
  "errors.CORE_INCOMPATIBLE": {
    "zh-CN": "项目需要更新后才能继续使用。请重新打开应用完成更新。",
    en: "This project needs an update before you can continue. Reopen the app to finish updating.",
  },
  "errors.CLOUD_NOT_CONFIGURED": {
    "zh-CN": "尚未配置云端地址或令牌。历史未被删除，请前往 Cloud 设置完成配置后重试。",
    en: "Cloud address or token is not configured yet. Open Cloud settings to configure it and try again.",
  },
  "errors.CLOUD_AUTH_REJECTED": {
    "zh-CN": "云端凭据验证未通过。请前往 Cloud 设置检查地址与令牌后重试。",
    en: "Cloud credentials were rejected. Check your address and token in Cloud settings and try again.",
  },
  "errors.CLOUD_SANDBOX_EXPIRED": {
    "zh-CN": "这段云端会话对应的沙箱已过期或不存在。请新建云端会话继续工作。",
    en: "The sandbox for this Cloud session has expired or no longer exists. Start a new Cloud session to continue.",
  },
  "errors.CLOUD_GATEWAY_UNAVAILABLE": {
    "zh-CN": "暂时无法连接云端服务。本地草稿已保留，请检查网络后重试。",
    en: "Couldn't reach the Cloud service right now. Your local draft is kept; check your network and try again.",
  },
  "errors.CLOUD_HANDSHAKE_TIMEOUT": {
    "zh-CN": "等待云端沙箱启动超时。本地草稿已保留，请重新连接。",
    en: "Timed out waiting for the Cloud sandbox to start. Your local draft is kept; try reconnecting.",
  },
  "errors.CLOUD_DISCONNECTED": {
    "zh-CN": "云端会话尚未连接。点击重新连接以加载远端历史。",
    en: "This Cloud session is disconnected. Reconnect to load its remote history.",
  },
  "errors.CLOUD_CONNECTION_CLOSED": {
    "zh-CN": "云端连接已断开。你的本地草稿已保留，请重新连接。",
    en: "The Cloud connection closed. Your local draft is kept; reconnect to continue.",
  },
  "errors.CLOUD_UNSUPPORTED_SESSION": {
    "zh-CN": "此旧版云端会话需要使用原客户端打开。",
    en: "This older Cloud session needs to be opened in the original client.",
  },
  "errors.CONFLICT": {
    "zh-CN": "应用需要重新打开才能继续。请退出后重新打开应用，你的内容不会丢失。",
    en: "The app needs to restart to continue. Quit and reopen it; your work won't be lost.",
  },
  "errors.RESYNC_REQUIRED": {
    "zh-CN": "内容已在别处更新，请刷新后再试。",
    en: "This was updated elsewhere. Refresh and try again.",
  },
  "errors.INVALID_PARAMS": {
    "zh-CN": "这个操作没有完成，请刷新后再试。",
    en: "That didn't work. Refresh and try again.",
  },
  "errors.ATTACHMENT_UNSUPPORTED": {
    "zh-CN": "不支持这个附件。可以附加图片、音频，或 UTF-8 编码的文本和源码文件。",
    en: "This attachment isn't supported. Attach an image, audio, or a UTF-8 text or source file.",
  },
  "errors.EXECUTION_CONFIGURATION_UNAVAILABLE": {
    "zh-CN": "历史仍可读取，请修复会话的执行配置后再发送。",
    en: "History is still readable. Repair this conversation's execution configuration before sending.",
  },
  "errors.ENVIRONMENT_PROFILE_REQUIRED": {
    "zh-CN": "运行环境脚本前，请在项目设置中配置授权的执行配置。",
    en: "Configure an authorized execution profile in project settings before running environment scripts.",
  },
  "errors.PROVIDER_CREDENTIAL_REQUIRED": {
    "zh-CN": "请填写 API Key，或保留已配置的凭据环境变量。",
    en: "Enter an API key or keep the configured credential environment variable.",
  },
  "errors.PROVIDER_CREDENTIAL_UNAVAILABLE": {
    "zh-CN": "模型供应商凭据不可用，请检查配置或解锁系统安全存储后重试。",
    en: "The provider credential is unavailable. Check the configuration or unlock system secure storage and try again.",
  },
  "errors.PROVIDER_TIMEOUT": {
    "zh-CN": "模型服务连接超时，请检查网络或代理设置后重试。",
    en: "Connecting to the model service timed out. Check your network or proxy settings and try again.",
  },
  "errors.PROVIDER_CONNECTION_FAILED": {
    "zh-CN": "无法连接到模型服务，请检查服务地址、网络代理和证书设置。",
    en: "Could not connect to the model service. Check the endpoint URL, proxy, and certificate settings.",
  },
  "errors.PROVIDER_REDIRECT": {
    "zh-CN": "模型服务返回了重定向，请改用最终服务地址。",
    en: "The model service returned a redirect. Use the final service URL instead.",
  },
  "errors.PROVIDER_AUTH_FAILED": {
    "zh-CN": "模型服务认证失败，请检查 API Key 与模型权限。",
    en: "Model service authentication failed. Check the API key and model permissions.",
  },
  "errors.PROVIDER_HTTP_ERROR": {
    "zh-CN": "模型服务返回了错误响应，请检查服务地址、代理或服务状态。",
    en: "The model service returned an error response. Check the endpoint URL, proxy, or service status.",
  },
  "errors.PROVIDER_STREAM_INVALID": {
    "zh-CN": "模型服务未返回有效的流式文本回复，请检查模型名称与 API 格式。",
    en: "The model service did not return a valid streaming text reply. Check the model name and API format.",
  },
  "errors.PROVIDER_DISCOVERY_INVALID": {
    "zh-CN": "未能从该服务获取有效的模型列表，请检查服务地址或手动添加模型。",
    en: "Could not read a valid model list from this service. Check the endpoint URL or add models manually.",
  },
  "errors.INVALID_RESPONSE": {
    "zh-CN": "收到的结果不完整，请重试。",
    en: "The result came back incomplete. Please try again.",
  },
  "errors.LIMIT_EXCEEDED": {
    "zh-CN": "内容太大，超过了上限。请减少文字或附件后再试。",
    en: "This is too large. Shorten the text or remove attachments and try again.",
  },
  "errors.INPUT_LIMIT_EXCEEDED": {
    "zh-CN": "输入内容超过 1 MiB，请减少文字或附件后再试。",
    en: "Input exceeds 1 MiB. Shorten the text or remove attachments and try again.",
  },
  "errors.CAPACITY_EXCEEDED": {
    "zh-CN": "同时进行的工作太多，请等一会儿再试。",
    en: "Too much is running at once. Wait a moment and try again.",
  },
  "errors.COMMAND_CONFLICT": {
    "zh-CN": "另一个操作还在进行，请等它完成后再试。",
    en: "Another action is still in progress. Try again when it finishes.",
  },
  "errors.RESOURCE_UNAVAILABLE": {
    "zh-CN": "要打开的内容已不存在，或暂时打不开。",
    en: "This item no longer exists or can't be opened right now.",
  },
  "errors.CAPTURE_BLOCKED": {
    "zh-CN": "无法截取页面。表单或其他内容可能受保护，或页面仍在变化。",
    en: "Couldn't capture the page. Forms or other content may be protected, or the page may still be changing.",
  },
  "errors.CONTROL_BUSY": {
    "zh-CN": "浏览器正忙，请稍后再试。",
    en: "The browser is busy. Try again in a moment.",
  },
  "errors.PROVIDER_LOST": {
    "zh-CN": "页面已失效，请关闭标签页后重新打开。",
    en: "This page is no longer available. Close the tab and reopen it.",
  },
  "errors.RESOURCE_BUSY": {
    "zh-CN": "这项内容正在被使用，请稍后再试。",
    en: "This item is in use. Try again in a moment.",
  },
  "errors.NOT_FOUND": {
    "zh-CN": "找不到要打开的内容，它可能已被删除。",
    en: "We couldn't find this. It may have been deleted.",
  },
  "errors.TARGET_CHANGED": {
    "zh-CN": "对话刚有新变化，这次操作没有执行，输入已保留。请看过最新内容后再试。",
    en: "The conversation just changed, so nothing was done and your input is kept. Check the latest and try again.",
  },
  "errors.TURN_BUSY": {
    "zh-CN": "上一条消息还在处理，请等它完成或先停止。",
    en: "The previous message is still running. Wait for it or stop it first.",
  },
  "errors.SUBMISSION_UNKNOWN": {
    "zh-CN": "还不确定这次操作是否完成。请先查看结果再决定是否重试，以免重复。",
    en: "We're not sure whether that finished. Check the result before trying again to avoid doing it twice.",
  },
  "errors.SUBMISSION_PENDING": {
    "zh-CN": "上一条消息尚未确认，已暂停新的写入以免重复，请先查看最新状态。",
    en: "The previous message status is still unconfirmed. New sends are paused to avoid duplicates—check the latest status first.",
  },
  "errors.ARENA_NOT_CONFIGURED": {
    "zh-CN": "尚未配置远端网关地址或访问令牌，请先完成连接配置。",
    en: "Remote gateway URL or access token is not configured yet. Configure the connection first.",
  },
  "errors.BOT_MODEL_AUTH_REQUIRED": {
    "zh-CN": "远端沙箱无法使用这个模型。请检查模型服务和沙箱授权。",
    en: "The sandbox cannot use this model. Check the model service and sandbox access.",
  },
  "errors.REMOTE_CREDENTIAL_UNSUPPORTED": {
    "zh-CN": "当前远端沙箱不支持写入自定义 API Key，请留空或升级沙箱后再试。",
    en: "This remote sandbox version does not support registering custom API keys at runtime yet. Leave API Key blank for a keyless or preconfigured gateway, or upgrade the sandbox.",
  },
  "errors.PROVIDER_MANAGED": {
    "zh-CN":
      "内置托管 Provider 由远端沙箱维护，不能直接覆盖。请改用新的 Provider ID（例如 custom）。",
    en: "Built-in managed providers are maintained by the sandbox and cannot be overwritten. Use a different Provider ID (e.g. custom).",
  },
  "errors.REVIEW_INCOMPLETE": {
    "zh-CN": "还有待确认的内容没有处理，请先处理完再继续。",
    en: "Some items still need your review. Finish them first.",
  },
  "errors.CONFIRMATION_STALE": {
    "zh-CN": "这次确认已过期，请重新确认。",
    en: "This confirmation expired. Please confirm again.",
  },
  "errors.TASK_CONTROL_REQUIRED": {
    "zh-CN": "这个对话由任务管理，请到对应的任务里操作。",
    en: "This conversation is managed by a task. Make the change from the task.",
  },
  "errors.CREATION_REJECTED": {
    "zh-CN": "对话没有创建成功，请检查会话设置后重试。",
    en: "The conversation wasn't created. Check its settings and try again.",
  },
  "errors.TASK_REJECTED": {
    "zh-CN": "任务没有创建成功，请检查任务设置后重试。",
    en: "The task wasn't created. Check its settings and try again.",
  },
  "errors.TASK_WORKSPACE_UNAVAILABLE": {
    "zh-CN": "任务的工作目录不可用，请确认它还在原来的位置。",
    en: "The task's folder isn't available. Make sure it's still where it was.",
  },
  "errors.TASK_CATALOG_READ_FAILED": {
    "zh-CN": "任务列表暂时读不出来，请重试。",
    en: "Couldn't load the task list. Please try again.",
  },
  "errors.RECONNECTING": {
    "zh-CN": "原连接刚断开，正在恢复。这条操作没有发出，恢复后再试一次。",
    en: "The previous connection just dropped and is recovering. Nothing was sent; try again once it's back.",
  },
  "errors.stopInProgress": {
    "zh-CN": "后台服务正在停止。请等连接恢复后再试。",
    en: "The background service is stopping. Try again once the connection returns.",
  },
  "errors.PERSISTED_HISTORY_UNAVAILABLE": {
    "zh-CN": "历史记录暂时打不开，请稍后重试。历史本身没有丢失。",
    en: "History can't be opened right now. Nothing is lost; try again in a moment.",
  },
  "errors.migrationPending": {
    "zh-CN": "旧版数据尚未导入，请在桌面应用中查看恢复选项。",
    en: "Earlier data hasn’t been imported. Open the desktop app for recovery options.",
  },
  "errors.MIGRATION_PENDING": {
    "zh-CN": "上次运行还没确认停止，暂时打不开。历史和草稿已保留，请先确认已停止。",
    en: "The project's last run hasn't confirmed it stopped, so it can't open yet. History and drafts are kept. Make sure the original task has stopped.",
  },
  "errors.UNSUPPORTED_PROFILE": {
    "zh-CN": "当前的模型设置不支持这个操作，请在会话配置里换一个模型。",
    en: "The current model settings don't support this. Choose another model in session configuration.",
  },
  "errors.MODEL_REASONING_EFFORT_UNSUPPORTED": {
    "zh-CN": "当前模型不支持所选推理强度，请选择支持的强度或服务默认值。",
    en: "The model does not support this reasoning effort. Choose a supported effort or the service default.",
  },
  "errors.PROFILE_NOT_SUPPORTED": {
    "zh-CN": "所选执行配置不支持此操作，请选择兼容的配置。（PROFILE_NOT_SUPPORTED）",
    en: "The selected profile does not support this operation. Choose a compatible profile. (PROFILE_NOT_SUPPORTED)",
  },
  "errors.PAIRING_EXPIRED": {
    "zh-CN": "邀请已过期，请在桌面应用里生成新的配对码。",
    en: "This invite expired. Create a new pairing code in the desktop app.",
  },
  "errors.PAIRING_USED": {
    "zh-CN": "这个邀请已经用过或被取消，请生成新的配对码。",
    en: "This invite was already used or canceled. Create a new pairing code.",
  },
  "errors.PAIRING_CANCELLED": { "zh-CN": "配对已取消。", en: "Pairing was canceled." },
  "errors.PROTOCOL_UNSUPPORTED": {
    "zh-CN": "这个客户端版本太旧，请更新后再连接。",
    en: "This app version is too old. Update it and connect again.",
  },
  "errors.DISCONNECTED": {
    "zh-CN": "与桌面应用的连接断开了。你的内容已保留，重新连接后再试。",
    en: "Lost connection to the desktop app. Your work is kept. Reconnect and try again.",
  },
  "errors.TIMEOUT": {
    "zh-CN": "等了太久没有回应，请重试。",
    en: "No response after waiting too long. Please try again.",
  },
  "errors.lifecycle": {
    "zh-CN": "项目没能启动或停止，请重试。",
    en: "The project couldn't start or stop. Please try again.",
  },
  "errors.action.retry": { "zh-CN": "重试", en: "Try again" },
  "errors.action.refresh": { "zh-CN": "刷新", en: "Refresh" },
  "errors.action.reconnect": { "zh-CN": "重新连接", en: "Reconnect" },
  "errors.action.openSettings": { "zh-CN": "打开设置", en: "Open settings" },
  "errors.approvalRefreshFailed": {
    "zh-CN": "暂时无法确认审批状态。",
    en: "Couldn't check the approval status right now.",
  },
  "errors.approvalUnknown": {
    "zh-CN": "还不确定审批结果是否已提交。请先刷新查看，不会自动重复提交。",
    en: "We're not sure your approval went through. Refresh to check; it won't be sent again automatically.",
  },
  "errors.turnFailed": {
    "zh-CN": "消息已发出，但这一轮没有完成。请查看对话里的结果。",
    en: "Your message was sent, but this turn didn't finish. Check the conversation for the result.",
  },
  "errors.turnRejected": {
    "zh-CN": "上一轮已经结束，这条内容没有发出，已保留在输入框。请检查后再发送。",
    en: "The previous turn already ended, so this wasn't sent. It's still in the input box; check it and send again.",
  },
  "errors.inboxProjectFailed": {
    "zh-CN": "{project}：{reason}已保留上次读取的问题。",
    en: "{project}: {reason} Showing the questions from the last read.",
  },
  "errors.workerRunMissing": {
    "zh-CN": "找不到这个对话所属的任务运行。",
    en: "Couldn't find the task run this conversation belongs to.",
  },
  "errors.storageAuthorizationRequired": {
    "zh-CN": "凭据访问需要授权。请检查系统授权后重试。",
    en: "Credential access needs authorization. Check your system permissions and try again.",
  },
  "errors.storageMissing": {
    "zh-CN": "钥匙串缺少解密本地凭据的主密钥，请恢复凭据或重新配置手机连接。",
    en: "The Keychain master key for encrypted credentials is missing. Restore the original key or reconfigure mobile access.",
  },
  "errors.activationBlockedSubmit": {
    "zh-CN": "项目暂时无法启动，草稿已保留。",
    en: "The project couldn’t start. Your draft is saved.",
  },
  "errors.activationBlockedConnect": {
    "zh-CN": "项目暂时无法启动，请重试或查看详情。",
    en: "The project couldn’t start. Try again or view the details.",
  },
  "errors.storageLocked": {
    "zh-CN": "暂时无法读取本地凭据。请检查凭据存储是否可访问后重试。",
    en: "Local credentials are unavailable. Check access to credential storage and try again.",
  },
  "errors.storageTimeout": {
    "zh-CN": "读取系统安全存储超时，请稍后重试。",
    en: "Reading system credential storage timed out. Try again.",
  },
  "errors.envelopeCorrupted": {
    "zh-CN": "已保存的加密凭据无法校验，请重新输入并保存密钥或重置凭据存储。",
    en: "Saved encrypted credentials could not be verified. Re-enter your API key or reset credential storage.",
  },
  "errors.credentialHostRestartRequired": {
    "zh-CN": "后台服务版本已更新，请重启应用或后台服务以恢复凭据访问。",
    en: "The background service was updated. Restart the app or Host service to restore credential access.",
  },
  "errors.remoteCredentialUnreadable": {
    "zh-CN": "无法解密手机连接凭据，请从同份备份恢复钥匙串，或重新配置并配对。",
    en: "The saved mobile connection credentials cannot be decrypted. Restore the matching Keychain master key and mobile connection settings from the same backup, then try again. Without a usable backup, set up mobile access again and re-pair your devices. A Provider API key cannot restore mobile access.",
  },
  "errors.remoteStateUnavailable": {
    "zh-CN": "手机连接配置尚未加载完成，请稍后重试。",
    en: "Remote configuration has not been loaded yet. Try again in a moment.",
  },
  "errors.localRelayUnavailable": {
    "zh-CN": "本机 Relay 组件不完整或签名校验未通过，无法启动内网连接。",
    en: "The local Relay bundle is incomplete or failed verification and could not start.",
  },
  "errors.localRelayAddressUnavailable": {
    "zh-CN": "无可用内网地址。请让电脑和手机连同一 Wi‑Fi 或 VPN 后重试。",
    en: "There is no usable local connection address. Connect your computer and phone to the same reachable Wi‑Fi or VPN, enable the local connection again, and generate a new QR code.",
  },
  "errors.localRelayStartFailed": {
    "zh-CN": "本机 Relay 启动失败，请检查端口占用或网络状态后重试。",
    en: "Failed to start the local Relay. Check port availability and network status, then try again.",
  },
  "errors.DESKTOP_RESPONSE_INVALID": {
    "zh-CN": "界面与后台服务版本数据不匹配，请重启应用后重试。",
    en: "The interface and background service data format do not match. Restart the app and try again.",
  },
  "errors.HISTORY_BUDGET_TOO_SMALL": {
    "zh-CN": "对话内容超过当前加载范围，暂时无法完整显示。你的内容和草稿已保留。",
    en: "This conversation exceeds the current display budget and cannot be loaded in full. Your history and draft are kept.",
  },
  "errors.RESPONSE_TOO_LARGE": {
    "zh-CN": "返回内容超过单次加载上限，暂时无法完整显示。你的内容和草稿已保留。",
    en: "The response exceeds the single-read size limit and cannot be loaded in full. Your history and draft are kept.",
  },
  "errors.HISTORY_ITEM_CHANGED": {
    "zh-CN": "这条记录刚刚更新，请重新加载该条内容。",
    en: "This entry was just updated. Reload it to view the latest content.",
  },
  "errors.HISTORY_CURSOR_STALE": {
    "zh-CN": "历史位置已变化，请刷新这段对话。草稿已保留。",
    en: "The history position changed. Refresh this conversation to continue; your draft is kept.",
  },
} as const;
