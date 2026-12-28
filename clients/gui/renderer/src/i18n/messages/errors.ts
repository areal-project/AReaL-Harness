// 错误码对应的用户文案。只写一次：发生了什么、工作有没有受影响、现在能做什么。
// 登记与动作见 renderer/src/errors/errorCopy.ts。
export const errorMessages = {
  "errors.scheduleCreationFailed": {
    "zh-CN": "会话创建未完成，请重试。",
    en: "Session creation did not finish. Try again.",
  },
  "errors.planGoal": {
    "zh-CN": "目标需要文字，且不能超过32000字节。",
    en: "Enter a goal of up to 32,000 bytes.",
  },
  "errors.planStages": { "zh-CN": "计划需要1至64个阶段。", en: "Include 1–64 stages in the plan." },
  "errors.planStageId": {
    "zh-CN": "阶段标识需要唯一的字母、数字、下划线或连字符，最多80字符。",
    en: "Use a unique ID of up to 80 letters, digits, underscores or hyphens.",
  },
  "errors.planInstruction": {
    "zh-CN": "阶段 {stage} 的指令需要文字，且不能超过32000字节。",
    en: "Enter instructions of up to 32,000 bytes for stage {stage}.",
  },
  "errors.planWrites": {
    "zh-CN": "阶段 {stage} 最多拥有256个写入文件。",
    en: "Stage {stage} can write up to 256 files.",
  },
  "errors.planPath": {
    "zh-CN": "请使用部署授权范围内的有效相对写入路径。",
    en: "Use a relative write path permitted by the deployment.",
  },
  "errors.planDuplicateDependency": {
    "zh-CN": "同一依赖不能同时作为执行依赖和集成依赖。",
    en: "A dependency cannot be both an execution and an integration dependency.",
  },
  "errors.planChecks": {
    "zh-CN": "阶段检查需要有效的命令参数，每阶段最多16项。",
    en: "Use valid command arguments and at most 16 checks per stage.",
  },
  "errors.planDependency": {
    "zh-CN": "阶段 {stage} 的依赖不存在。",
    en: "Stage {stage} refers to a missing dependency.",
  },
  "errors.planCycle": {
    "zh-CN": "依赖包含环，请调整执行依赖或集成依赖。",
    en: "Break the cycle in the execution or integration dependencies.",
  },
  "errors.planSize": { "zh-CN": "计划不能超过256 KiB。", en: "The plan cannot exceed 256 KiB." },
  "errors.agentMissingIdentity": {
    "zh-CN": "旧版创建记录缺少请求标识，无法确认结果；当前指令保持锁定。",
    en: "The old record has no request ID to check. Instructions remain locked.",
  },
  "errors.agentUnconfirmed": {
    "zh-CN": "尚未找到原创建请求的确认记录；不能确定是否创建成功，不会重发。",
    en: "No confirmation found. Creation is still uncertain and will not be repeated.",
  },
  "errors.agentChanged": {
    "zh-CN": "当前创建记录已变化，请重新查看。",
    en: "The creation record has changed. Check again.",
  },
  "errors.agentProfile": {
    "zh-CN": "所选预设不可用，请重新选择。",
    en: "This preset is unavailable. Choose another.",
  },
  "errors.agentModel": {
    "zh-CN": "所选模型不可用，请重新选择。",
    en: "This model is unavailable. Choose another.",
  },
  "errors.agentInstructions": {
    "zh-CN": "附加指令不能超过 16 KiB（UTF-8）。",
    en: "Additional instructions cannot exceed 16 KiB (UTF-8).",
  },
  "errors.agentNeedsProfile": {
    "zh-CN": "选择 Skills 需要有效预设。",
    en: "Choose a valid preset before selecting skills.",
  },
  "errors.agentSkills": {
    "zh-CN": "所选 Skills 不属于当前预设，请重新选择。",
    en: "Select skills from the current preset.",
  },
  "errors.agentTools": { "zh-CN": "最多指定 128 个工具。", en: "Specify up to 128 tools." },
  "errors.agentReceipt": {
    "zh-CN": "子任务结果不匹配，请刷新状态。",
    en: "The subtask receipt does not match. Refresh the status.",
  },
  "errors.reviewDraft": {
    "zh-CN": "评论草稿无法读取，原记录已保留。",
    en: "Could not read the comment draft. The original is preserved.",
  },
  "errors.reviewConflict": {
    "zh-CN": "目标任务已有评论草稿，原评论已保留。",
    en: "The destination already has a draft. The original comment is preserved.",
  },
  "errors.reviewSide": {
    "zh-CN": "请在同一版本中选择评论行。",
    en: "Select lines from the same version.",
  },
  "errors.reviewRange": { "zh-CN": "请选择 1–1000 行代码。", en: "Select 1–1,000 lines of code." },
  "errors.reviewHidden": {
    "zh-CN": "所选范围包含未显示的代码，请在当前差异中重新选择。",
    en: "The range includes hidden lines. Select lines in the current diff.",
  },
  "errors.reviewPending": {
    "zh-CN": "当前输入正在提交或等待确认，请稍后添加评论。",
    en: "Wait for submission to finish or be confirmed before commenting.",
  },
  "errors.reviewTurn": { "zh-CN": "缺少待比较轮次", en: "Choose a turn to compare." },
  "errors.reviewMismatch": {
    "zh-CN": "比较结果不属于所选轮次",
    en: "The comparison does not match the selected turn.",
  },
  "errors.reviewChanged": {
    "zh-CN": "改动版本已变化，请刷新改动并重新审查。",
    en: "The changes have been updated. Refresh and review them again.",
  },
  "errors.attachmentExpandLimit": {
    "zh-CN": "文本超过展开上限 1 MiB，请作为附件发送",
    en: "Text over 1 MiB cannot be expanded. Send it as an attachment.",
  },
  "errors.skillDraft": {
    "zh-CN": "Skills 草稿无法读取，请移除后重新附加。",
    en: "Could not read the skill draft. Remove and reattach the skill.",
  },
  "errors.skillSize": {
    "zh-CN": "Skills 正文超过消息附件上限 256 KiB",
    en: "Skill content exceeds the 256 KiB attachment limit.",
  },
  "errors.skillPage": { "zh-CN": "Skills 分页无效", en: "The skill page is invalid." },
  "errors.skillRead": {
    "zh-CN": "Skills 读取失败，草稿已保留。",
    en: "Skill loading failed. Your draft is saved.",
  },
  "errors.skillReadDetail": {
    "zh-CN": "无法读取 Skills：{reason}",
    en: "Could not read the skill. {reason}",
  },
  "errors.scheduleIdentity": { "zh-CN": "任务身份不匹配", en: "The task identity does not match." },
  "errors.draftSync": {
    "zh-CN": "项目能力信息尚未同步完成，草稿已保留，请稍后重试。",
    en: "Project capabilities are still syncing. Draft saved. Try again shortly.",
  },
  "errors.draftProfile": {
    "zh-CN": "所选任务配置尚未加载或已失效，草稿已保留，请重新确认后再发送。",
    en: "The task profile is unavailable or expired. Check it before sending. Draft saved.",
  },
  "errors.draftPermissionSupport": {
    "zh-CN": "当前项目后台不支持权限模式，草稿已保留，请更新后再试。",
    en: "Update the project service to use permission modes. Draft saved.",
  },
  "errors.draftFullAccess": {
    "zh-CN": "当前项目未启用完全访问权限，草稿已保留，请切换权限后再发送。",
    en: "Full access is disabled for this project. Change permissions before sending. Draft saved.",
  },
  "errors.draftSkillVersion": {
    "zh-CN": "当前任务配置未提供所选 Skill 的确切版本，草稿已保留。",
    en: "The task profile lacks the selected skill version. Draft saved.",
  },
  "errors.draftStorage": {
    "zh-CN": "本地存储已满或不可用，无法安全记录目标创建身份，已阻止发送。",
    en: "Local storage is full or unavailable. Sending stopped to protect the creation record.",
  },
  "errors.draftAttachmentOwner": {
    "zh-CN": "无法确认附件所属的执行会话，草稿已保留。",
    en: "Could not confirm which session owns the attachment. Draft saved.",
  },
  "errors.annotationPending": {
    "zh-CN": "请先确认或取消当前图片标注。",
    en: "Confirm or cancel the current image annotation first.",
  },
  "errors.terminalNoIdentity": {
    "zh-CN": "原终端创建标识不可用；请在进程管理中查看资源。",
    en: "The terminal request ID is unavailable. Check resources in Processes.",
  },
  "errors.terminalNotFound": {
    "zh-CN": "尚未找到原终端，请查看创建结果。",
    en: "Original terminal not found yet. Check the creation result.",
  },
  "errors.historyPage": {
    "zh-CN": "运行记录分页未前进，请重试读取。",
    en: "Run history did not advance. Try loading it again.",
  },
  "errors.historyTarget": {
    "zh-CN": "运行记录与通知目标不匹配。",
    en: "The run does not match the notification.",
  },
  "errors.taskObservation": {
    "zh-CN": "返回的任务与所选任务不符",
    en: "The result does not match the selected task.",
  },
  "errors.inboxChanged": {
    "zh-CN": "待确认记录已变化，请刷新 Inbox。",
    en: "The pending record changed. Refresh the inbox.",
  },
  "errors.scheduleNoIdentity": {
    "zh-CN": "会话创建结果缺少身份，请查看原请求的状态。",
    en: "The new session has no identifier. Check the original request.",
  },
  "errors.artifactList": {
    "zh-CN": "产物目录响应不完整，请重新读取。",
    en: "The artifact list is incomplete. Reload it.",
  },
  "errors.artifactVersion": {
    "zh-CN": "产物版本已变化，请重新读取。",
    en: "The artifact version changed. Reload it.",
  },
  "errors.artifactChunk": {
    "zh-CN": "产物分块不完整，请重新读取。",
    en: "The artifact chunk is incomplete. Reload it.",
  },
  "errors.workerLimit": {
    "zh-CN": "并发数应为1至{limit}的整数。",
    en: "Enter a whole number from 1 to {limit}.",
  },
  "errors.channelPage": {
    "zh-CN": "频道读取未前进，请刷新后重试",
    en: "The channel did not advance. Refresh and try again.",
  },
  "errors.attachmentRelease": {
    "zh-CN": "释放结果待确认；请刷新上传记录，不会自动重发。",
    en: "Release is unconfirmed. Refresh the upload history. The request will not be repeated.",
  },
  "errors.processIdentity": {
    "zh-CN": "原创建标识不可用，请查看进程列表。",
    en: "The original creation ID is unavailable. Check the process list.",
  },
  "errors.processMissing": {
    "zh-CN": "尚未找到原创建结果；不会再次创建，请稍后查看。",
    en: "No creation result found yet. Check again later. No new process will be created.",
  },
  "errors.processCleanup": {
    "zh-CN": "停止请求已返回，但资源清理尚未确认，请刷新后查看。",
    en: "Stop returned, but cleanup is unconfirmed. Refresh to check.",
  },
  "errors.processSession": {
    "zh-CN": "会话资源是否已清理仍未确认。",
    en: "Session resource cleanup is still unconfirmed.",
  },
  "errors.processRemaining": {
    "zh-CN": "仍有资源未确认清理，请在高级诊断中核查旧资源。",
    en: "Some resource cleanup is unconfirmed. Check old resources in advanced diagnostics.",
  },
  "errors.deliveryVersion": {
    "zh-CN": "交付版本已变化，请重新读取文件。",
    en: "The delivery version changed. Reload the file.",
  },
  "errors.deliveryIncomplete": {
    "zh-CN": "文件内容不完整，请重新读取。",
    en: "The file is incomplete. Reload it.",
  },
  "errors.deliveryMismatch": {
    "zh-CN": "文件内容不匹配，请重新读取文件。",
    en: "The file receipt does not match. Reload the file.",
  },
  "errors.deliveryList": {
    "zh-CN": "交付版本已变化，请重新读取文件列表。",
    en: "The delivery version changed. Reload the file list.",
  },
  "errors.terminalRecord": {
    "zh-CN": "原终端创建记录不可用，请在进程管理中查看资源；不会自动重建。",
    en: "Terminal record unavailable. Check Processes. The terminal will not be recreated automatically.",
  },
  "errors.terminalRejected": {
    "zh-CN": "终端创建被拒绝，请显式重试。",
    en: "Terminal creation was rejected. Retry manually.",
  },
  "errors.terminalPending": {
    "zh-CN": "终端创建结果尚未确认，请查看原请求的状态。",
    en: "Terminal creation is unconfirmed. Check the original request.",
  },
  "errors.terminalSave": {
    "zh-CN": "终端已创建，但本机恢复记录未保存，请查看原请求的状态。",
    en: "Terminal created, but the recovery record was not saved. Check the original request.",
  },
  "errors.answerMismatch": {
    "zh-CN": "回答结果与原任务运行不符，请查看原频道。",
    en: "The reply receipt does not match the original run. Check the original channel.",
  },
  "errors.scheduleRejected": {
    "zh-CN": "会话创建已被拒绝，请重试。",
    en: "Session creation was rejected. Try again.",
  },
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
  "errors.EXPIRED": {
    "zh-CN": "这条消息已等待 24 小时，未能发送。如需继续，请重新发送。",
    en: "This message expired after 24 hours without being sent. Send it again to continue.",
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
  "errors.activationIncomplete": {
    "zh-CN": "项目启动未完成。请检查模型凭据和系统钥匙串访问权限后重试。",
    en: "Project startup didn’t finish. Check model credentials and Keychain access, then retry.",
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
