export const remoteMessages = {
  "remote.projects": {
    "zh-CN": "项目",
    en: "Projects",
  },
  "settings.relayService.reconfigure": {
    "zh-CN": "原服务器程序、服务及数据已移除，可修改信息重新部署。",
    en: "The previous program, service and data are removed. Edit the server details to deploy again.",
  },
  "settings.relayService.correctAddress": {
    "zh-CN": "可修正 HTTPS 地址。更换 SSH 目标前，先移除服务及数据并检查状态。",
    en: "Correct the HTTPS origin. Before changing the SSH target, remove the service and data and check its status.",
  },
  "settings.relayService.targetPlaceholder": {
    "zh-CN": "root@relay.example.com",
    en: "root@relay.example.com",
  },
  "settings.relayService.localSelected": {
    "zh-CN": "已选择本机 Relay · {host}",
    en: "Local relay selected · {host}",
  },
  "settings.relayService.title": { "zh-CN": "Relay 服务", en: "Relay service" },
  "settings.relayService.description": {
    "zh-CN": "默认在本机启动，手机可通过互通的内网或 VPN 直接扫码连接。",
    en: "Start on this computer and scan from a phone on a reachable private network or VPN.",
  },
  "settings.relayService.local": { "zh-CN": "本机 Relay", en: "Local relay" },
  "settings.relayService.localDescription": {
    "zh-CN": "自动选择内网地址。手机与电脑之间需要网络互通。请用 AReaL Remote App 扫描配对链接。",
    en: "Chooses a LAN address automatically. The phone must be able to reach the computer. Scan the link in the AReaL Remote app.",
  },
  "settings.relayService.startLocal": {
    "zh-CN": "开启内网连接",
    en: "Enable private network connection",
  },
  "settings.relayService.stopLocal": { "zh-CN": "停止本机 Relay", en: "Stop local relay" },
  "settings.relayService.localRunning": {
    "zh-CN": "本机服务运行中 · {address}",
    en: "Local service running \u00b7 {address}",
  },
  "settings.relayService.readyLocal": {
    "zh-CN": "内网入口已就绪 · {host}。手机需能通过内网或 VPN 访问此地址。",
    en: "Private network entry ready \u00b7 {host}. Your phone must be able to reach this address through a private network or VPN.",
  },
  "settings.relayService.scanLocal": {
    "zh-CN": "在 AReaL Remote App 中扫描。手机需能通过内网或 VPN 访问这台电脑。",
    en: "Scan in the AReaL Remote app. Your phone must be able to reach this computer through a private network or VPN.",
  },
  "settings.relayService.ssh": { "zh-CN": "部署到 Linux 服务器", en: "Deploy to a Linux server" },
  "settings.relayService.sshDescription": {
    "zh-CN": "沿用本机 SSH 信任配置；需 root/免密 sudo、域名及 80/443 端口。",
    en: "Uses local SSH trust settings. Requires root or passwordless sudo, a domain, and reachable ports 80 and 443.",
  },
  "settings.relayService.target": { "zh-CN": "SSH 目标", en: "SSH target" },
  "settings.relayService.port": { "zh-CN": "SSH 端口", en: "SSH port" },
  "settings.relayService.address": { "zh-CN": "服务器 HTTPS 地址", en: "Server HTTPS origin" },
  "settings.relayService.deploy": { "zh-CN": "部署并连接", en: "Deploy and connect" },
  "settings.relayService.inspect": { "zh-CN": "检查服务器状态", en: "Check server status" },
  "settings.relayService.upgrade": { "zh-CN": "升级服务", en: "Upgrade service" },
  "settings.relayService.remove": { "zh-CN": "移除服务器服务", en: "Remove server service" },
  "settings.relayService.removeData": {
    "zh-CN": "同时永久删除服务器数据和证书",
    en: "Also permanently delete server data and certificates",
  },
  "settings.relayService.pending": {
    "zh-CN": "上次操作结果待确认，请先检查服务器状态再继续。",
    en: "The previous operation needs reconciliation. Check server status before another operation.",
  },
  "settings.relayService.serverRunning": {
    "zh-CN": "服务器进程运行中。HTTPS 与手机连接状态需分别确认。证书会自动续期。",
    en: "Server process running. Verify HTTPS and phone connectivity separately. Certificates renew automatically.",
  },
  "settings.relayService.serverStopped": {
    "zh-CN": "服务器服务未运行",
    en: "Server service is stopped",
  },
  "settings.relayService.working": {
    "zh-CN": "正在处理服务器任务，可继续查看连接状态。",
    en: "Working on the server. Connection status remains available.",
  },
  "settings.relayService.finished": { "zh-CN": "服务器任务已完成", en: "Server task complete" },
  "settings.relayService.external": {
    "zh-CN": "使用已有外部服务",
    en: "Use an existing external service",
  },
  "settings.relayService.externalDescription": {
    "zh-CN": "明确输入你信任的 HTTPS 地址和管理员一次性登记码。",
    en: "Enter a trusted HTTPS origin and an administrator-issued one-time enrollment code.",
  },
  "settings.relayService.saved": { "zh-CN": "已登记的服务", en: "Registered services" },
  "settings.relayService.selected": { "zh-CN": "使用中", en: "Selected" },
  "settings.relayService.use": { "zh-CN": "切换到此服务", en: "Use this service" },
  "settings.relayService.optionsDisclosure": {
    "zh-CN": "中继方式与高级选项",
    en: "Relay mode and advanced options",
  },
  "settings.relayService.botManagedLabel": {
    "zh-CN": "账号托管中继：{base}",
    en: "Account-hosted relay: {base}",
  },
  "settings.relayService.botEnableAction": {
    "zh-CN": "使用 Bot 账号一键开启中继",
    en: "Enable hosted relay with Bot account",
  },
  "settings.relayService.botRoomsRefresh": {
    "zh-CN": "刷新桌面房间",
    en: "Refresh desktop rooms",
  },
  "settings.relayService.botRoomsManage": {
    "zh-CN": "管理桌面房间",
    en: "Manage desktop rooms",
  },
  "settings.relayService.botRoomsEmpty": {
    "zh-CN": "当前账号下尚无已登记的桌面房间。",
    en: "No desktop rooms registered under this account yet.",
  },
  "settings.relayService.botRoomRevoked": { "zh-CN": "已撤销", en: "Revoked" },
  "settings.relayService.botRoomOnline": { "zh-CN": "在线", en: "Online" },
  "settings.relayService.botRoomOffline": { "zh-CN": "离线", en: "Offline" },
  "settings.relayService.botRoomRevokeAction": { "zh-CN": "撤销", en: "Revoke" },
  "settings.relayService.switchToLocalFallback": {
    "zh-CN": "临时切回本机局域网中继",
    en: "Switch temporarily to local LAN relay",
  },
  "settings.mobileSettings.pushRegistered": {
    "zh-CN": "推送已开",
    en: "Push on",
  },
  "settings.mobileSettings.pushUnregistered": {
    "zh-CN": "推送未开",
    en: "Push off",
  },
  "settings.mobileSettings.pushSupported": {
    "zh-CN": "此 Relay 已开启推送",
    en: "This relay supports push notifications",
  },
  "settings.mobileSettings.pushUnsupported": {
    "zh-CN": "这个 Relay 未开启推送",
    en: "This relay does not support push notifications",
  },
  "settings.mobileSettings.allowThisIOSAppToConnect": {
    "zh-CN": "允许这个 iOS App 访问吗？",
    en: "Allow this iOS app to connect?",
  },
  "settings.mobileSettings.clientKindAndroid": {
    "zh-CN": "Android",
    en: "Android",
  },
  "settings.mobileSettings.clientKindIOS": {
    "zh-CN": "iPhone",
    en: "iPhone",
  },
  "settings.mobileSettings.clientKindWeb": {
    "zh-CN": "浏览器",
    en: "Browser",
  },
  "settings.mobileSettings.confirmDevice": {
    "zh-CN": "确认设备",
    en: "Confirm device",
  },
  "settings.mobileSettings.allowThisBrowserToConnect": {
    "zh-CN": "允许这台浏览器访问吗？",
    en: "Allow this browser to connect?",
  },
  "settings.mobileSettings.onceConfirmedItCanAccessTheProjects": {
    "zh-CN": "确认后可访问所选项目。设备名仅供参考，请比对完整指纹。",
    en: "Once confirmed, it can access the projects you select. The device name is for reference. Check the full fingerprint.",
  },
  "settings.mobileSettings.checkTheFullDeviceFingerprint": {
    "zh-CN": "比对完整设备指纹",
    en: "Check the full device fingerprint",
  },
  "settings.mobileSettings.compareEveryCharacterWithTheFingerprintShown": {
    "zh-CN": "请与设备上显示的指纹逐字比对。",
    en: "Compare every character with the fingerprint shown on the device.",
  },
  "settings.mobileSettings.thisOlderDeviceNeedsReviewAndIs": {
    "zh-CN": "旧设备需要复核，尚未授权",
    en: "This older device needs review and is not authorized",
  },
  "settings.mobileSettings.revoked": {
    "zh-CN": "已撤销",
    en: "Revoked",
  },
  "settings.mobileSettings.authorizedRevisionValue": {
    "zh-CN": "已授权 · 版本 {value0, number}",
    en: "Authorized · Revision {value0, number}",
  },
  "settings.mobileSettings.chooseAccessibleProjects": {
    "zh-CN": "选择可访问的项目",
    en: "Choose accessible projects",
  },
  "settings.mobileSettings.authorizeOnlyTheProjectsNeededTheDevice": {
    "zh-CN": "仅授权所需项目。设备可读取所选项目的会话正文与结果。",
    en: "Authorize only the projects needed. The device can read conversation content and results in those projects.",
  },
  "settings.mobileSettings.addAProjectInTheDesktopApp": {
    "zh-CN": "先在桌面添加项目，再回来确认连接。",
    en: "Add a project in the desktop app, then return to confirm the connection.",
  },
  "settings.mobileSettings.permissionPreset": {
    "zh-CN": "权限预设",
    en: "Permission preset",
  },
  "settings.mobileSettings.accessPermissions": {
    "zh-CN": "访问权限",
    en: "Access permissions",
  },
  "settings.mobileSettings.viewOnly": {
    "zh-CN": "仅查看",
    en: "View only",
  },
  "settings.mobileSettings.viewConversationsReviewResultsAndChanges": {
    "zh-CN": "查看会话、审查结果与变更",
    en: "View conversations, review results, and changes",
  },
  "settings.mobileSettings.canOperate": {
    "zh-CN": "可操作",
    en: "Can operate",
  },
  "settings.mobileSettings.alsoSendStopAnswerAndPauseTasks": {
    "zh-CN": "还可发送、停止、回答与暂停任务",
    en: "Also send, stop, answer, and pause tasks",
  },
  "settings.mobileSettings.eachOperationStillRequiresPermissionAndSession": {
    "zh-CN": "每次操作仍需通过电脑上的权限与会话状态检查。",
    en: "Each operation still requires permission and session-state checks on the computer.",
  },
  "settings.mobileSettings.confirmPairing": {
    "zh-CN": "允许连接",
    en: "Allow",
  },
  "settings.mobileSettings.saveAccess": {
    "zh-CN": "保存",
    en: "Save",
  },
  "settings.mobileSettings.rejectPairing": {
    "zh-CN": "拒绝",
    en: "Reject",
  },
  "settings.mobileSettings.revokeAccess": {
    "zh-CN": "撤销访问",
    en: "Revoke access",
  },
  "settings.mobileSettings.theHostIsOfflineOrTheBackground": {
    "zh-CN": "后台服务已离线或连接不可用：{value0}",
    en: "The host is offline or the background connection is unavailable: {value0}",
  },
  "settings.mobileSettings.phoneConnectionSettings": {
    "zh-CN": "手机连接设置",
    en: "Phone connection settings",
  },
  "settings.mobileSettings.continueYourWorkFromAPhoneOr": {
    "zh-CN": "在手机或浏览器中，继续电脑上的工作。",
    en: "Continue your work from a phone or browser.",
  },
  "settings.mobileSettings.connectionSteps": {
    "zh-CN": "连接步骤",
    en: "Connection steps",
  },
  "settings.mobileSettings.chooseAConnectionMethod": {
    "zh-CN": "选择连接方式",
    en: "Choose a connection method",
  },
  "settings.mobileSettings.openThePairingLink": {
    "zh-CN": "打开配对链接",
    en: "Open the pairing link",
  },
  "settings.mobileSettings.enableAConnectionEntryFirst": {
    "zh-CN": "先开启连接入口",
    en: "Enable a connection entry first",
  },
  "settings.mobileSettings.theInvitationExpiresInTwoMinutes": {
    "zh-CN": "邀请两分钟内有效",
    en: "The invitation expires in two minutes",
  },
  "settings.mobileSettings.checkTheFingerprintAndAccessScope": {
    "zh-CN": "确认指纹与访问范围",
    en: "Check the fingerprint and access scope",
  },
  "settings.mobileSettings.remoteAccessIsOff": {
    "zh-CN": "远程连接尚未开启",
    en: "Remote access is off",
  },
  "settings.mobileSettings.httpsConnectionEntryConfigured": {
    "zh-CN": "HTTPS 连接入口已配置",
    en: "HTTPS connection entry configured",
  },
  "settings.mobileSettings.onlyABrowserOnThisComputerCan": {
    "zh-CN": "仅这台电脑的浏览器可连接",
    en: "Only a browser on this computer can connect",
  },
  "settings.mobileSettings.phoneAccessStillDependsOnTheNetwork": {
    "zh-CN": "手机能否访问仍取决于网络与证书配置。",
    en: "Phone access still depends on the network and certificate configuration.",
  },
  "settings.mobileSettings.thisLocalLinkCannotBeOpenedOn": {
    "zh-CN": "本机链接不能在手机上打开。手机需要先配置 HTTPS 访问。",
    en: "This local link cannot be opened on a phone. Configure HTTPS access first.",
  },
  "settings.mobileSettings.setUpPhoneAccess": {
    "zh-CN": "设置手机访问",
    en: "Set up phone access",
  },
  "settings.mobileSettings.confirmConnectionRequests": {
    "zh-CN": "确认连接请求",
    en: "Confirm connection requests",
  },
  "settings.mobileSettings.connectANewDevice": {
    "zh-CN": "连接新设备",
    en: "Connect a new device",
  },
  "settings.mobileSettings.openTheLinkThenReturnHereTo": {
    "zh-CN": "打开链接，然后回到这里确认",
    en: "Open the link, then return here to confirm",
  },
  "settings.mobileSettings.connectANewDevice2": {
    "zh-CN": "连接一台新设备",
    en: "Connect a new device",
  },
  "settings.mobileSettings.scanTheQRCodeWithYourPhone": {
    "zh-CN": "用手机扫描二维码，或在浏览器打开链接。",
    en: "Scan the QR code with your phone or open the link in a browser.",
  },
  "settings.mobileSettings.copyTheLinkIntoABrowserOn": {
    "zh-CN": "将链接复制到这台电脑的浏览器。",
    en: "Copy the link into a browser on this computer.",
  },
  "settings.mobileSettings.accessIsAllowedOnlyAfterYouConfirm": {
    "zh-CN": "只有你在电脑上确认设备、项目和权限后，对方才能访问。",
    en: "Access is allowed only after you confirm the device, projects, and permissions on this computer.",
  },
  "settings.mobileSettings.connectionMethod": {
    "zh-CN": "连接方式",
    en: "Connection method",
  },
  "settings.mobileSettings.pairingEntry": {
    "zh-CN": "配对入口",
    en: "Pairing entry",
  },
  "settings.mobileSettings.directConnection": {
    "zh-CN": "直接连接",
    en: "Direct connection",
  },
  "settings.mobileSettings.relayService": {
    "zh-CN": "中继服务",
    en: "Relay service",
  },
  "settings.mobileSettings.enableLocalEntry": {
    "zh-CN": "启用本机入口",
    en: "Enable local entry",
  },
  "settings.mobileSettings.generatePairingLink": {
    "zh-CN": "生成配对链接",
    en: "Generate pairing link",
  },
  "settings.mobileSettings.phonePairingQRCode": {
    "zh-CN": "手机配对二维码",
    en: "Phone pairing QR code",
  },
  "settings.mobileSettings.pairingLink": {
    "zh-CN": "配对链接",
    en: "Pairing link",
  },
  "settings.mobileSettings.validForTwoMinutesAndOneDevice": {
    "zh-CN": "两分钟内有效，仅允许一台设备申请。请勿分享给不信任的设备。",
    en: "Valid for two minutes and one device request. Do not share it with devices you do not trust.",
  },
  "settings.mobileSettings.copyFailedSelectTheLinkAndCopy": {
    "zh-CN": "复制失败，请选中链接手动复制",
    en: "Copy failed. Select the link and copy it manually.",
  },
  "settings.mobileSettings.copyLink": {
    "zh-CN": "复制链接",
    en: "Copy link",
  },
  "settings.mobileSettings.cancelInvitation": {
    "zh-CN": "取消邀请",
    en: "Cancel invitation",
  },
  "settings.mobileSettings.thePairingInvitationHasExpiredGenerateA": {
    "zh-CN": "配对邀请已过期，请生成新邀请。",
    en: "The pairing invitation has expired. Generate a new invitation.",
  },
  "settings.mobileSettings.howDoExistingDevicesReconnect": {
    "zh-CN": "已有设备如何重新连接？",
    en: "How do existing devices reconnect?",
  },
  "settings.mobileSettings.openThisLinkInAnAuthorizedBrowser": {
    "zh-CN": "在已授权的浏览器中打开此链接；清除浏览器身份后需要重新配对。",
    en: "Open this link in an authorized browser. Clearing the browser identity requires pairing again.",
  },
  "settings.mobileSettings.currentConnectionLink": {
    "zh-CN": "当前连接链接",
    en: "Current connection link",
  },
  "settings.mobileSettings.authorizedDevices": {
    "zh-CN": "已授权设备",
    en: "Authorized devices",
  },
  "settings.mobileSettings.savingAccessScopeOrRevokingAccessCloses": {
    "zh-CN": "保存范围或撤销会关闭该设备的现有连接。已下载的数据无法追回。",
    en: "Saving access scope or revoking access closes this device's existing connections. Downloaded data cannot be recalled.",
  },
  "settings.mobileSettings.browserDevice": {
    "zh-CN": "浏览器设备",
    en: "Browser device",
  },
  "settings.mobileSettings.needsReview": {
    "zh-CN": "需重新确认",
    en: "Needs reconfirmation",
  },
  "settings.mobileSettings.managePermissions": {
    "zh-CN": "管理权限",
    en: "Manage permissions",
  },
  "settings.mobileSettings.noPairedDevicesYet": {
    "zh-CN": "还没有已配对设备",
    en: "No paired devices yet",
  },
  "settings.mobileSettings.phoneAccessAndNetworkSettings": {
    "zh-CN": "手机访问与网络设置",
    en: "Phone access and network settings",
  },
  "settings.mobileSettings.configureHTTPSTailscaleOrARelayService": {
    "zh-CN": "配置 HTTPS、Tailscale 或中继服务",
    en: "Configure HTTPS, Tailscale, or a relay service",
  },
  "settings.mobileSettings.configurePhoneAccess": {
    "zh-CN": "配置手机访问",
    en: "Configure phone access",
  },
  "settings.mobileSettings.chooseHowYourPhoneConnects": {
    "zh-CN": "选择手机访问方式。",
    en: "Choose how your phone connects.",
  },
  "settings.mobileSettings.accessMethod": {
    "zh-CN": "访问方式",
    en: "Access method",
  },
  "settings.mobileSettings.phoneAccessMethod": {
    "zh-CN": "手机访问方式",
    en: "Phone access method",
  },
  "settings.mobileSettings.privateNetwork": {
    "zh-CN": "私人网络",
    en: "Private network",
  },
  "settings.mobileSettings.publicInternet": {
    "zh-CN": "公网",
    en: "Public internet",
  },
  "settings.mobileSettings.organizationNetwork": {
    "zh-CN": "组织网络",
    en: "Organization network",
  },
  "settings.mobileSettings.connectionDetailsAndDiagnostics": {
    "zh-CN": "连接详情与诊断",
    en: "Connection details and diagnostics",
  },
  "settings.mobileSettings.phonesUsingServeMustJoinTheSame": {
    "zh-CN": "手机须加入同一 tailnet。本机检测成功不代表手机能连接。",
    en: "Phones must join the same tailnet. A successful local check does not mean a phone can connect.",
  },
  "settings.mobileSettings.ifTheHostIsOfflineCheckThe": {
    "zh-CN": "后台离线时请回到电脑检查；配对链接过期时请重新生成邀请。",
    en: "If the host is offline, check the background service on your computer. If the pairing link expires, generate a new invitation.",
  },
  "settings.mobileSettings.checkNetworkTools": {
    "zh-CN": "检测网络工具",
    en: "Check network tools",
  },
  "settings.mobileSettings.unknown": {
    "zh-CN": "未知",
    en: "Unknown",
  },
  "settings.mobileSettings.hostHTTPSSupportIsEnabledThePhone": {
    "zh-CN": "本机 HTTPS 能力已启用；手机证书与网络链路仍需验证。",
    en: "Host HTTPS support is enabled. The phone certificate and network path still need verification.",
  },
  "settings.mobileSettings.tailscaleServePrivateNetwork": {
    "zh-CN": "Tailscale Serve · 私人网络",
    en: "Tailscale Serve · Private network",
  },
  "settings.mobileSettings.yourPhoneAndComputerMustJoinThe": {
    "zh-CN": "手机和电脑需加入同一 Tailscale 网络。",
    en: "Your phone and computer must join the same Tailscale network.",
  },
  "settings.mobileSettings.httpsPort": {
    "zh-CN": "HTTPS 端口",
    en: "HTTPS port",
  },
  "settings.mobileSettings.serveHTTPSPort": {
    "zh-CN": "Serve HTTPS 端口",
    en: "Serve HTTPS port",
  },
  "settings.mobileSettings.generateServePlan": {
    "zh-CN": "生成 Serve 方案",
    en: "Generate Serve plan",
  },
  "settings.mobileSettings.iConfirmThisPlanMayChangeThe": {
    "zh-CN": "我明确确认按此方案更改本机网络配置，创建持久 Serve 映射。",
    en: "I confirm this plan may change the network configuration on this computer and create a persistent Serve mapping.",
  },
  "settings.mobileSettings.confirmAndApplyServe": {
    "zh-CN": "确认并应用 Serve",
    en: "Confirm and apply Serve",
  },
  "settings.mobileSettings.generateAPlanThenConfirmItBefore": {
    "zh-CN": "生成方案后，确认再应用。",
    en: "Generate a plan, then confirm it before applying.",
  },
  "settings.mobileSettings.tailscaleFunnelPublicInternet": {
    "zh-CN": "Tailscale Funnel · 公网",
    en: "Tailscale Funnel · Public internet",
  },
  "settings.mobileSettings.publishTheRemoteEntryPairingAndOperations": {
    "zh-CN": "公开 Remote 入口；配对与操作仍需授权。",
    en: "Publish the Remote entry. Pairing and operations still require authorization.",
  },
  "settings.mobileSettings.configureServeOnThePrivateNetworkBefore": {
    "zh-CN": "请先在私人网络中配置 Serve，再生成公网方案。",
    en: "Configure Serve on the private network before generating a public access plan.",
  },
  "settings.mobileSettings.aboutPublicAccess": {
    "zh-CN": "公网访问说明",
    en: "About public access",
  },
  "settings.mobileSettings.theEntryStaysPrivateByDefaultFunnel": {
    "zh-CN": "Funnel 会让入口可从互联网访问，配对仍需指纹和桌面确认。更改后需重新配对。",
    en: "Funnel makes the entry reachable from the internet; pairing still needs the fingerprint and desktop approval. Pair again after changing this.",
  },
  "settings.mobileSettings.private": {
    "zh-CN": "私人",
    en: "Private",
  },
  "settings.mobileSettings.needsVerification": {
    "zh-CN": "待确认",
    en: "Needs verification",
  },
  "settings.mobileSettings.none": {
    "zh-CN": "无",
    en: "None",
  },
  "settings.mobileSettings.theTargetScopeIsStillPresent": {
    "zh-CN": "目标范围仍在",
    en: "The target scope is still present",
  },
  "settings.mobileSettings.theOriginalScopeIsStillPresent": {
    "zh-CN": "原范围仍在",
    en: "The original scope is still present",
  },
  "settings.mobileSettings.theMappingNoLongerExists": {
    "zh-CN": "映射已不存在",
    en: "The mapping no longer exists",
  },
  "settings.mobileSettings.theMappingWasChangedExternally": {
    "zh-CN": "映射已被外部更改",
    en: "The mapping was changed externally",
  },
  "settings.mobileSettings.generatePublicFunnelPlan": {
    "zh-CN": "生成公网 Funnel 方案",
    en: "Generate public Funnel plan",
  },
  "settings.mobileSettings.generatePlanToRestorePrivateEntry": {
    "zh-CN": "生成恢复私人入口方案",
    en: "Generate plan to restore private entry",
  },
  "settings.mobileSettings.changingScopeInvalidatesCurrentInvitationsAndConnections": {
    "zh-CN": "范围变化会使当前邀请和连接失效，请重新配对。",
    en: "Changing scope invalidates current invitations and connections. Pair again.",
  },
  "settings.mobileSettings.iConfirmThisPlanMayChangeThe2": {
    "zh-CN": "我明确确认按此方案更改入口访问范围。",
    en: "I confirm this plan may change the entry access scope.",
  },
  "settings.mobileSettings.iConfirmAgainThatThisRemoteEntry": {
    "zh-CN": "我再次确认将此 Remote 入口公开到互联网。",
    en: "I confirm again that this Remote entry will be public on the internet.",
  },
  "settings.mobileSettings.confirmAccessScopeChange": {
    "zh-CN": "确认更改入口范围",
    en: "Confirm access scope change",
  },
  "settings.mobileSettings.organizationHTTPS": {
    "zh-CN": "组织 HTTPS",
    en: "Organization HTTPS",
  },
  "settings.mobileSettings.useAnHTTPSEntryConfiguredByYour": {
    "zh-CN": "使用组织已配置的 HTTPS 入口。",
    en: "Use an HTTPS entry configured by your organization.",
  },
  "settings.mobileSettings.organizationHTTPSOrigin": {
    "zh-CN": "组织 HTTPS origin",
    en: "Organization HTTPS origin",
  },
  "settings.mobileSettings.accessScope": {
    "zh-CN": "访问范围",
    en: "Access scope",
  },
  "settings.mobileSettings.organizationEntryAccessScope": {
    "zh-CN": "组织入口访问范围",
    en: "Organization entry access scope",
  },
  "settings.mobileSettings.privateOrganizationNetwork": {
    "zh-CN": "组织私有网络",
    en: "Private organization network",
  },
  "settings.mobileSettings.mayBePubliclyAccessible": {
    "zh-CN": "可能公开访问",
    en: "May be publicly accessible",
  },
  "settings.mobileSettings.organizationEntryRequirements": {
    "zh-CN": "组织入口要求",
    en: "Organization entry requirements",
  },
  "settings.mobileSettings.thisSavesOnlyTheExactHTTPSOrigin": {
    "zh-CN": "只保存 HTTPS 来源和配对链接。代理、证书和访问控制由组织配置。",
    en: "Only the HTTPS origin and pairing link are saved. Your organization configures the proxy, certificates, and access control.",
  },
  "settings.mobileSettings.iConfirmTheOrganizationEntryIsReady": {
    "zh-CN": "我确认组织入口已安排妥当，并同意保存此来源；应用不会配置或验证代理、证书和 ACL。",
    en: "I confirm the organization entry is ready and agree to save this origin. The app does not configure or verify the proxy, certificates, or ACL.",
  },
  "settings.mobileSettings.iConfirmAgainThatThisHTTPSEntry": {
    "zh-CN": "我再次确认此 HTTPS 入口可能被公网访问。",
    en: "I confirm again that this HTTPS entry may be publicly accessible.",
  },
  "settings.mobileSettings.saveOrganizationHTTPSOrigin": {
    "zh-CN": "保存组织 HTTPS 来源",
    en: "Save organization HTTPS origin",
  },
  "settings.mobileSettings.networkConfigurationStatus": {
    "zh-CN": "网络配置状态",
    en: "Network configuration status",
  },
  "settings.mobileSettings.configurationStatus": {
    "zh-CN": "配置状态",
    en: "Configuration status",
  },
  "settings.mobileSettings.organizationEntry": {
    "zh-CN": "组织入口",
    en: "Organization entry",
  },
  "settings.mobileSettings.publicEntry": {
    "zh-CN": "公网入口",
    en: "Public entry",
  },
  "settings.mobileSettings.privateEntry": {
    "zh-CN": "私人入口",
    en: "Private entry",
  },
  "settings.mobileSettings.notConfigured": {
    "zh-CN": "待配置",
    en: "Not configured",
  },
  "settings.mobileSettings.phoneConnectionNeedsVerification": {
    "zh-CN": "手机连接待验证",
    en: "Phone connection needs verification",
  },
  "settings.mobileSettings.restoreOrRemoveThisAppSNetwork": {
    "zh-CN": "恢复或移除本应用网络配置",
    en: "Restore or remove this app's network configuration",
  },
  "settings.mobileSettings.restoreChecksTheActualScopeOfThe": {
    "zh-CN": "恢复仅检查已有映射；移除仅撤销本应用创建的映射。",
    en: "Restore only checks the existing mapping. Remove only revokes mappings this app created.",
  },
  "settings.mobileSettings.iConfirmOnlyThisAppSRecords": {
    "zh-CN": "我确认仅处理本应用记录，并选择下方恢复或移除操作。",
    en: "I confirm only this app's records will be handled and choose restore or removal below.",
  },
  "settings.mobileSettings.verifyAndRestore": {
    "zh-CN": "检查并恢复",
    en: "Verify and restore",
  },
  "settings.mobileSettings.removeNetworkConfiguration": {
    "zh-CN": "移除网络配置",
    en: "Remove network configuration",
  },
  "settings.mobileSettings.connectThroughARelayService": {
    "zh-CN": "通过中继服务连接",
    en: "Connect through a relay service",
  },
  "settings.mobileSettings.yourOrganizationProvidesASameOriginHTTPS": {
    "zh-CN": "由组织提供 HTTPS 远程页面，手机仍须比对指纹并经桌面批准。",
    en: "Your organization provides the HTTPS Remote page. Phones still need fingerprint checks and desktop approval.",
  },
  "settings.mobileSettings.enrollOrReconnectRelay": {
    "zh-CN": "登记或重新连接 Relay",
    en: "Enroll or reconnect Relay",
  },
  "settings.mobileSettings.relayHTTPSOrigin": {
    "zh-CN": "Relay HTTPS 来源",
    en: "Relay HTTPS origin",
  },
  "settings.mobileSettings.administratorOneTimeEnrollmentCode": {
    "zh-CN": "管理员一次性登记码",
    en: "Administrator one-time enrollment code",
  },
  "settings.mobileSettings.initialEnrollmentChangingTheOriginOrRe": {
    "zh-CN": "首次登记或更换来源需要管理员生成的一次性码，已登记的来源可留空。",
    en: "First enrollment or a new origin needs a one-time code from an administrator. Leave blank for an enrolled origin.",
  },
  "settings.mobileSettings.iTrustTheRemotePageProvidedBy": {
    "zh-CN": "我信任此 HTTPS 来源的 Remote 页面，并确认登记到此 Relay。",
    en: "I trust the Remote page from this HTTPS origin and confirm enrolling with this Relay.",
  },
  "settings.mobileSettings.enrollOrEnableRelay": {
    "zh-CN": "登记或启用 Relay",
    en: "Enroll or enable Relay",
  },
  "settings.mobileSettings.disconnectRelay": {
    "zh-CN": "关闭 Relay 连接",
    en: "Disconnect Relay",
  },
  "settings.mobileSettings.relayIsConnectedActualPhoneReachabilityHas": {
    "zh-CN": "Relay 已连接；手机实际可达性尚未验证。",
    en: "Relay is connected. Actual phone reachability has not been verified.",
  },
  "settings.mobileSettings.relayIsDisconnectedCheckTheServiceAnd": {
    "zh-CN": "Relay 未连接；请检查服务与 HTTPS 证书。",
    en: "Relay is disconnected. Check the service and HTTPS certificate.",
  },
  "settings.mobileSettings.relayIsOff": {
    "zh-CN": "Relay 已关闭。",
    en: "Relay is off.",
  },
  "settings.mobileSettings.closeConnectionEntry": {
    "zh-CN": "关闭连接入口",
    en: "Close connection entry",
  },
  "settings.mobileSettings.stopTheEntryFirstThenRemoveThis": {
    "zh-CN": "先停止入口，再移除本应用的网络映射；撤销失败会保留恢复提示。",
    en: "Stop the entry first, then remove this app's network mapping. A recovery prompt remains if removal fails.",
  },
  "settings.mobileSettings.turnOffRemoteAndRemoveMapping": {
    "zh-CN": "关闭 Remote 并移除映射",
    en: "Turn off Remote and remove mapping",
  },
  "settings.trajectorySettings.retryRequestedUploadProgressWillUpdateAutomatically": {
    "zh-CN": "已请求重试，上传进度将自动更新。",
    en: "Retry requested. Upload progress will update automatically.",
  },
  "settings.trajectorySettings.uploadControlsAppliedCaptureSettingsWillApply": {
    "zh-CN": "上传控制已生效；当前任务结束且后台空闲后应用新采集设置。",
    en: "Upload controls applied. Capture settings will apply automatically when the current task ends and Core is idle.",
  },
  "settings.trajectorySettings.dataFlywheelIsOnTheBackgroundService": {
    "zh-CN": "数据飞轮已开启，保留的待传和失败轨迹将由后台继续上传。",
    en: "Data flywheel is on. The background service will continue uploading retained pending and failed trajectories.",
  },
  "settings.trajectorySettings.dataFlywheelIsOffSavedTrajectoriesRemain": {
    "zh-CN": "数据飞轮已关闭，已保存的轨迹保留在本地。",
    en: "Data flywheel is off. Saved trajectories remain on this computer.",
  },
  "settings.trajectorySettings.couldNotReadTrajectoryUploadStatus": {
    "zh-CN": "无法读取轨迹上传状态。",
    en: "Could not read trajectory upload status.",
  },
  "settings.trajectorySettings.dataFlywheelStatus": {
    "zh-CN": "数据飞轮状态",
    en: "Data flywheel status",
  },
  "settings.trajectorySettings.trajectoryUploads": {
    "zh-CN": "轨迹上传",
    en: "Trajectory uploads",
  },
  "settings.trajectorySettings.uploadsRunInTheBackgroundStatusUpdates": {
    "zh-CN": "后台自动上传，状态定期更新。",
    en: "Uploads run in the background. Status updates periodically.",
  },
  "settings.trajectorySettings.refreshUploadStatus": {
    "zh-CN": "刷新上传状态",
    en: "Refresh upload status",
  },
  "settings.trajectorySettings.backgroundServiceDisconnected": {
    "zh-CN": "后台未连接",
    en: "Background service disconnected",
  },
  "settings.trajectorySettings.reading": {
    "zh-CN": "读取中…",
    en: "Reading…",
  },
  "settings.trajectorySettings.requestingRetry": {
    "zh-CN": "请求重试中…",
    en: "Requesting retry…",
  },
  "settings.trajectorySettings.applyingChange": {
    "zh-CN": "应用开关中…",
    en: "Applying change…",
  },
  "settings.trajectorySettings.uploadStatusHasNotBeenRead": {
    "zh-CN": "尚未读取上传状态",
    en: "Upload status has not been read",
  },
  "settings.trajectorySettings.dataFlywheel": {
    "zh-CN": "数据飞轮开关",
    en: "Data flywheel",
  },
  "settings.trajectorySettings.backgroundUploadsAreOnNewCaptureSettings": {
    "zh-CN": "后台上传已开启；后台空闲后自动应用新采集设置，不中断任务。",
    en: "Background uploads are on. New capture settings apply when Core is idle without canceling the current task.",
  },
  "settings.trajectorySettings.backgroundTrajectoryUploadsAreOnReEnabling": {
    "zh-CN": "已启用后台轨迹上传；重新开启会补传仍保留的待传和失败记录。",
    en: "Background trajectory uploads are on. Re-enabling uploads retries retained pending and failed records.",
  },
  "settings.trajectorySettings.trajectoryExportIsOffConfigurationAndDisk": {
    "zh-CN": "未开启轨迹导出；已有配置和磁盘缓存保留，重新开启后继续上传。",
    en: "Trajectory export is off. Configuration and disk cache are retained. Uploads continue when enabled again.",
  },
  "settings.trajectorySettings.configurationStatus": {
    "zh-CN": "配置状态",
    en: "Configuration status",
  },
  "settings.trajectorySettings.configureTheDestinationAndAuthenticationInUser": {
    "zh-CN": "请先通过用户配置或独立接入脚本配置接收地址和认证。",
    en: "Configure the destination and authentication in user settings or a standalone setup script first.",
  },
  "settings.trajectorySettings.thisCoreDoesNotProvideAControl": {
    "zh-CN": "当前版本不支持此开关，请升级后重试。",
    en: "This Core does not support this switch. Upgrade Core.",
  },
  "settings.trajectorySettings.manageTheDestinationAuthenticationAndCapacityIn": {
    "zh-CN": "上传地址和认证在配置文件中设置，这里只控制开关。",
    en: "Set the destination and authentication in the configuration file. This switch only turns uploads on or off.",
  },
  "settings.trajectorySettings.uploadProcess": {
    "zh-CN": "上传进程",
    en: "Upload process",
  },
  "settings.trajectorySettings.theBackgroundUploadProcessIsRunning": {
    "zh-CN": "后台上传进程正在运行。",
    en: "The background upload process is running.",
  },
  "settings.trajectorySettings.refreshingDoesNotStartTheUploadProcess": {
    "zh-CN": "刷新不会启动上传进程。",
    en: "Refreshing does not start the upload process.",
  },
  "settings.trajectorySettings.running": {
    "zh-CN": "运行中",
    en: "Running",
  },
  "settings.trajectorySettings.notRunning": {
    "zh-CN": "未运行",
    en: "Not running",
  },
  "settings.trajectorySettings.uploadDestination": {
    "zh-CN": "上传地址",
    en: "Upload destination",
  },
  "settings.trajectorySettings.notConfigured": {
    "zh-CN": "尚未配置",
    en: "Not configured",
  },
  "settings.trajectorySettings.queueAndFailures": {
    "zh-CN": "队列与失败",
    en: "Queue and failures",
  },
  "settings.trajectorySettings.thisReflectsTheUploadQueueOnlyIt": {
    "zh-CN": "仅反映上传队列，不代表远端已完成数据分析或入库。",
    en: "This reflects the upload queue only. It does not confirm remote analysis or storage.",
  },
  "settings.trajectorySettings.retryUploads": {
    "zh-CN": "重试上传",
    en: "Retry uploads",
  },
  "settings.trajectorySettings.pendingUploadingFailed": {
    "zh-CN": "待上传 / 上传中 / 失败",
    en: "Pending / Uploading / Failed",
  },
  "settings.trajectorySettings.uploaded": {
    "zh-CN": "已上传",
    en: "Uploaded",
  },
  "settings.trajectorySettings.lastSuccessfulUploadValue": {
    "zh-CN": "最近成功：{value0}",
    en: "Last successful upload: {value0}",
  },
  "settings.trajectorySettings.queueStorage": {
    "zh-CN": "队列占用",
    en: "Queue storage",
  },
  "settings.trajectorySettings.evictedDroppedFromMemoryTooLarge": {
    "zh-CN": "已淘汰 / 内存丢弃 / 过大丢弃",
    en: "Evicted / Dropped from memory / Too large",
  },
  "settings.trajectorySettings.evictedOrDroppedDataCannotBeRecovered": {
    "zh-CN": "已淘汰或丢弃的数据无法重试恢复。",
    en: "Evicted or dropped data cannot be recovered by retrying.",
  },
  "settings.trajectorySettings.latestFailure": {
    "zh-CN": "最近失败原因",
    en: "Latest failure",
  },
  "settings.trajectorySettings.noFailuresRecorded": {
    "zh-CN": "暂无失败记录",
    en: "No failures recorded",
  },
  "settings.trajectorySettings.modelCallDuration": {
    "zh-CN": "模型调用耗时",
    en: "Model call duration",
  },
  "settings.trajectorySettings.modelCallsWithDurationData": {
    "zh-CN": "有耗时记录的模型调用",
    en: "Model calls with duration data",
  },
  "settings.trajectorySettings.upToTheLatest100RecordsRetries": {
    "zh-CN": "最近最多 100 条；重试不重复计数，缺失耗时保持未知。",
    en: "Up to the latest 100 records. Retries are not counted twice. Missing durations remain unknown.",
  },
  "settings.trajectorySettings.totalAverageMaximumCallDuration": {
    "zh-CN": "调用耗时总和 / 平均 / 最大",
    en: "Total / Average / Maximum call duration",
  },
  "settings.trajectorySettings.thisCoreDoesNotProvideAModel": {
    "zh-CN": "当前版本未提供模型调用耗时汇总，耗时未知。",
    en: "This Core does not provide a model call duration summary. Duration is unknown.",
  },
  "settings.trajectorySettings.recentUploadRecords": {
    "zh-CN": "最近上传记录",
    en: "Recent upload records",
  },
  "settings.trajectorySettings.showsUpToTheLatest100Records": {
    "zh-CN":
      "最近最多 100 条，每页 {pageSize, number} 条；事件发生、记录创建与上传成功时间分别显示。",
    en: "Up to the latest 100 records, {pageSize, number} per page, with separate event, record creation, and successful upload times.",
  },
  "settings.trajectorySettings.uploadRecordsPagination": {
    "zh-CN": "上传记录分页",
    en: "Upload records pagination",
  },
  "settings.trajectorySettings.recordRange": {
    "zh-CN": "第 {from, number}–{to, number} 条，共 {total, number} 条",
    en: "{from, number}–{to, number} of {total, number} records",
  },
  "settings.trajectorySettings.recordPage": {
    "zh-CN": "第 {page, number} / {total, number} 页",
    en: "Page {page, number} / {total, number}",
  },
  "settings.trajectorySettings.previousPage": {
    "zh-CN": "上一页",
    en: "Previous",
  },
  "settings.trajectorySettings.nextPage": {
    "zh-CN": "下一页",
    en: "Next",
  },
  "settings.trajectorySettings.noTrajectoryUploadRecordsYet": {
    "zh-CN": "暂无轨迹上传记录。",
    en: "No trajectory upload records yet.",
  },
  "settings.trajectorySettings.modelValue": {
    "zh-CN": "模型 {value0}",
    en: "Model {value0}",
  },
  "settings.trajectorySettings.uploadConfigurationAndLimits": {
    "zh-CN": "上传配置与限制",
    en: "Upload configuration and limits",
  },
  "settings.trajectorySettings.configurationFile": {
    "zh-CN": "配置文件",
    en: "Configuration file",
  },
  "settings.trajectorySettings.localUploadCache": {
    "zh-CN": "本地上传缓存",
    en: "Local upload cache",
  },
  "settings.trajectorySettings.retryAndBufferLimits": {
    "zh-CN": "重试与缓冲限制",
    en: "Retry and buffer limits",
  },
  "settings.trajectorySettings.configureTheUploadDestinationAndAuthenticationBefore": {
    "zh-CN": "首次使用需先配置上传地址与认证。",
    en: "Configure the upload destination and authentication before first use.",
  },
  "settings.trajectoryToggle.statusNeedsConfirmation": {
    "zh-CN": "状态待确认",
    en: "Status needs confirmation",
  },
  "settings.trajectoryToggle.onPendingApplication": {
    "zh-CN": "已开启 · 待应用",
    en: "On · Pending application",
  },
  "settings.trajectoryToggle.on": {
    "zh-CN": "已开启",
    en: "On",
  },
  "settings.trajectoryToggle.onNeedsAttention": {
    "zh-CN": "已开启 · 需检查",
    en: "On · Needs attention",
  },
  "settings.trajectoryToggle.off": {
    "zh-CN": "未开启",
    en: "Off",
  },
  "settings.trajectoryToggle.enableDataFlywheel": {
    "zh-CN": "启用数据飞轮",
    en: "Enable data flywheel",
  },
  "settings.usageDashboard.couldNotReadUsageStatistics": {
    "zh-CN": "无法读取使用统计",
    en: "Could not read usage statistics",
  },
  "settings.usageDashboard.readingLocalUsageRecords": {
    "zh-CN": "正在读取本机使用记录…",
    en: "Reading local usage records…",
  },
  "settings.usageDashboard.retry": {
    "zh-CN": "重试",
    en: "Retry",
  },
  "settings.usageDashboard.localRecordsAllWorkspaces": {
    "zh-CN": "本机记录 · 所有工作区",
    en: "Local records · All workspaces",
  },
  "settings.usageDashboard.syncing": {
    "zh-CN": "同步中…",
    en: "Syncing…",
  },
  "settings.usageDashboard.syncHistory": {
    "zh-CN": "同步历史",
    en: "Sync history",
  },
  "settings.usageDashboard.totalTime": {
    "zh-CN": "累计使用",
    en: "Total time",
  },
  "settings.usageDashboard.currentStreak": {
    "zh-CN": "连续使用",
    en: "Current streak",
  },
  "settings.usageDashboard.totalTokens": {
    "zh-CN": "累计 Token",
    en: "Total tokens",
  },
  "settings.usageDashboard.todaySTokens": {
    "zh-CN": "今日 Token",
    en: "Today's tokens",
  },
  "settings.usageDashboard.yesterdaySTokens": {
    "zh-CN": "昨日 Token",
    en: "Yesterday's tokens",
  },
  "settings.usageDashboard.skillCalls": {
    "zh-CN": "Skills 调用",
    en: "Skill calls",
  },
  "settings.usageDashboard.usageActivity": {
    "zh-CN": "使用活跃度",
    en: "Usage activity",
  },
  "settings.usageDashboard.darkerColorsMeanMoreTimeUsedThat": {
    "zh-CN": "颜色越深，当天使用时间越长",
    en: "Darker colors mean more time used that day",
  },
  "settings.usageDashboard.statisticsYear": {
    "zh-CN": "统计年份",
    en: "Statistics year",
  },
  "settings.usageDashboard.less": {
    "zh-CN": "少",
    en: "Less",
  },
  "settings.usageDashboard.noUsage": {
    "zh-CN": "未使用",
    en: "No usage",
  },
  "settings.usageDashboard.lessThan30Minutes": {
    "zh-CN": "不足 30 分钟",
    en: "Less than 30 minutes",
  },
  "settings.usageDashboard.3060Minutes": {
    "zh-CN": "30–60 分钟",
    en: "30–60 minutes",
  },
  "settings.usageDashboard.12Hours": {
    "zh-CN": "1–2 小时",
    en: "1–2 hours",
  },
  "settings.usageDashboard.moreThan2Hours": {
    "zh-CN": "2 小时以上",
    en: "More than 2 hours",
  },
  "settings.usageDashboard.more": {
    "zh-CN": "多",
    en: "More",
  },
  "settings.usageDashboard.today": {
    "zh-CN": "今天",
    en: "Today",
  },
  "settings.usageDashboard.yesterday": {
    "zh-CN": "昨天",
    en: "Yesterday",
  },
  "settings.usageDashboard.timeUsed": {
    "zh-CN": "使用时间",
    en: "Time used",
  },
  "settings.usageDashboard.skillRankings": {
    "zh-CN": "Skills 排行",
    en: "Skill rankings",
  },
  "settings.usageDashboard.totalSuccessfulCallsSortedByCount": {
    "zh-CN": "累计成功调用 · 按次数排序",
    en: "Total successful calls · Sorted by count",
  },
  "settings.usageDashboard.searchSkillRankings": {
    "zh-CN": "搜索 Skills 排行",
    en: "Search skill rankings",
  },
  "settings.usageDashboard.searchSkills": {
    "zh-CN": "搜索 Skills …",
    en: "Search skills…",
  },
  "settings.usageDashboard.noMatchingSkills": {
    "zh-CN": "没有匹配的 Skills",
    en: "No matching skills",
  },
  "settings.usageDashboard.noSkillCallsYet": {
    "zh-CN": "还没有 Skills 调用记录",
    en: "No skill calls yet",
  },
  "settings.usageDashboard.tryAnotherSearch": {
    "zh-CN": "试试其他关键词。",
    en: "Try another search.",
  },
  "settings.usageDashboard.callsAppearHereAfterTheAgentSuccessfully": {
    "zh-CN": "Agent 成功读取 Skills 入口后，调用次数会出现在这里。",
    en: "Calls appear here after the agent successfully reads a skill entry file.",
  },
  "settings.usageDashboard.howStatisticsAreCounted": {
    "zh-CN": "统计口径与数据范围",
    en: "How statistics are counted",
  },
  "settings.serviceStatusSettings.couldNotReadBackgroundServiceStatusTry": {
    "zh-CN": "后台状态读取失败，请重试。{value0}",
    en: "Could not read background service status. Try again. {value0}",
  },
  "settings.serviceStatusSettings.backgroundServiceStopped": {
    "zh-CN": "后台已关闭",
    en: "Background service stopped",
  },
  "settings.serviceStatusSettings.stopCanceled": {
    "zh-CN": "已取消关闭",
    en: "Stop canceled",
  },
  "settings.serviceStatusSettings.stopResultNeedsConfirmation": {
    "zh-CN": "关闭结果待确认",
    en: "Stop result needs confirmation",
  },
  "settings.serviceStatusSettings.backgroundServiceRestoredConfigurationAndHistoryWere": {
    "zh-CN": "后台已恢复，配置和历史已保留。",
    en: "Background service restored. Configuration and history were retained.",
  },
  "settings.serviceStatusSettings.exportCanceled": {
    "zh-CN": "已取消导出",
    en: "Export canceled",
  },
  "settings.serviceStatusSettings.diagnosticsSavedToValue": {
    "zh-CN": "诊断包已保存至 {value0}",
    en: "Diagnostics saved to {value0}",
  },
  "settings.serviceStatusSettings.couldNotSaveDiagnosticsChooseAnotherLocation": {
    "zh-CN": "诊断包保存失败，请选择其他位置后重试。",
    en: "Could not save diagnostics. Choose another location and try again.",
  },
  "settings.serviceStatusSettings.backgroundServiceManagement": {
    "zh-CN": "后台服务管理",
    en: "Background service management",
  },
  "settings.host.login": { "zh-CN": "登录后运行后台", en: "Run background service at login" },
  "settings.host.loginDescription": {
    "zh-CN": "从系统服务状态读取。开启前请先完成工作并明确停止当前后台。",
    en: "Shows the system service state. Finish your work and explicitly stop the current service before enabling.",
  },
  "settings.host.update": { "zh-CN": "后台更新", en: "Background service update" },
  "settings.host.updateDescription": {
    "zh-CN": "应用本机已安装的版本。",
    en: "Apply a version already installed on this computer.",
  },
  "settings.host.restartPending": {
    "zh-CN": "版本 {value0} 等待后台重启。",
    en: "Version {value0} is waiting for the background service to restart.",
  },
  "settings.host.checkUpdate": { "zh-CN": "检查原请求", en: "Check original request" },
  "settings.host.targetVersion": { "zh-CN": "目标版本", en: "Target version" },
  "settings.host.prepareUpdate": { "zh-CN": "准备更新", en: "Prepare update" },
  "settings.host.applyUpdate": { "zh-CN": "空闲时重启并更新", en: "Restart and update when idle" },
  "settings.host.idleUpdate": {
    "zh-CN": "后台忙碌时会拒绝此次重启，可稍后检查状态。",
    en: "A busy service rejects this restart. You can check its state later.",
  },
  "settings.host.originalUpdatePending": {
    "zh-CN": "原升级请求尚未结算，请检查原请求。",
    en: "The original update request is unsettled. Check that request.",
  },
  "settings.serviceStatusSettings.sharedBackgroundService": {
    "zh-CN": "共享后台",
    en: "Shared background service",
  },
  "settings.serviceStatusSettings.refreshServiceStatus": {
    "zh-CN": "刷新后台状态",
    en: "Refresh service status",
  },
  "settings.serviceStatusSettings.backgroundService": {
    "zh-CN": "后台服务",
    en: "Background service",
  },
  "settings.serviceStatusSettings.theInterfaceIsConnectedWorkspaceStatusNeeds": {
    "zh-CN": "界面已连接，工作区状态待确认",
    en: "The interface is connected. Workspace status needs confirmation.",
  },
  "settings.serviceStatusSettings.connected": {
    "zh-CN": "已连接",
    en: "Connected",
  },
  "settings.serviceStatusSettings.disconnected": {
    "zh-CN": "未连接",
    en: "Disconnected",
  },
  "settings.serviceStatusSettings.closeWindow": {
    "zh-CN": "关闭窗口",
    en: "Close window",
  },
  "settings.serviceStatusSettings.hidesTheInterfaceWhileTheBackgroundService": {
    "zh-CN": "仅隐藏界面，后台继续运行；再次启动可回到已有窗口。",
    en: "Hides the interface while the background service continues running. Opening the app again returns to the existing window.",
  },
  "settings.serviceStatusSettings.quitApplication": {
    "zh-CN": "退出应用",
    en: "Quit application",
  },
  "settings.serviceStatusSettings.keepsBackgroundRunningByDefault": {
    "zh-CN": "默认保持共享后台运行。有任务时可停止任务并退出，需再次确认。",
    en: "Keeps the shared backend running by default. When tasks are active, you can choose to stop them and quit after a second confirmation.",
  },
  "settings.serviceStatusSettings.quitAReaLHarness": {
    "zh-CN": "退出 AReaL Harness",
    en: "Quit AReaL Harness",
  },
  "settings.serviceStatusSettings.quitRequirements": {
    "zh-CN": "桌面服务停止条件",
    en: "Desktop service stop requirements",
  },
  "settings.serviceStatusSettings.theBackgroundServiceIsConfirmedStopped": {
    "zh-CN": "后台已确认停止。",
    en: "The background service is confirmed stopped.",
  },
  "settings.serviceStatusSettings.disconnectedCheckWhetherTheBackgroundServiceIs": {
    "zh-CN": "当前未连接，后台是否仍在运行需要检查。",
    en: "Disconnected. Check whether the background service is still running.",
  },
  "settings.serviceStatusSettings.theCurrentCheckAllowsASafeStop": {
    "zh-CN": "当前检查允许安全停止。",
    en: "The current check allows a safe stop.",
  },
  "settings.serviceStatusSettings.blockingItemsAreListedBelowOpenThe": {
    "zh-CN": "阻塞事项列在下方；打开对应对话、任务或进程处理后再检查。",
    en: "Blocking items are listed below. Open the relevant conversation, task, or process, resolve them, then check again.",
  },
  "settings.serviceStatusSettings.resourceCheckAndRecovery": {
    "zh-CN": "资源检查与恢复",
    en: "Resource check and recovery",
  },
  "settings.serviceStatusSettings.checkAndRecover": {
    "zh-CN": "检查与恢复",
    en: "Check and recover",
  },
  "settings.serviceStatusSettings.processing": {
    "zh-CN": "正在处理…",
    en: "Processing…",
  },
  "settings.serviceStatusSettings.modelConfigurationIsUpdating": {
    "zh-CN": "模型配置正在更新。",
    en: "Model configuration is updating.",
  },
  "settings.serviceStatusSettings.localDiagnostics": {
    "zh-CN": "本地诊断",
    en: "Local diagnostics",
  },
  "settings.serviceStatusSettings.diagnosticsArchive": {
    "zh-CN": "诊断包",
    en: "Diagnostics archive",
  },
  "settings.serviceStatusSettings.saveLocalConnectionAndProcessFailureRecords": {
    "zh-CN": "保存本机连接和进程故障记录，后台离线时也能导出，不含对话和凭据。",
    en: "Save local connection and process failure records, exportable even when offline. Excludes conversations and credentials.",
  },
  "settings.serviceStatusSettings.exportDiagnostics": {
    "zh-CN": "导出诊断包…",
    en: "Export diagnostics…",
  },
  "settings.serviceStatusSettings.previousBackgroundServiceReview": {
    "zh-CN": "原后台核查结果",
    en: "Previous background service review",
  },
  "settings.serviceStatusSettings.cleanupConfirmed": {
    "zh-CN": "清理已确认",
    en: "Cleanup confirmed",
  },
  "settings.serviceStatusSettings.safeToStop": {
    "zh-CN": "可安全停止",
    en: "Safe to stop",
  },
  "settings.serviceStatusSettings.needsReview": {
    "zh-CN": "待核查",
    en: "Needs review",
  },
  "settings.serviceStatusSettings.workspaceNotStarted": {
    "zh-CN": "工作区尚未启动",
    en: "Workspace not started",
  },
  "settings.serviceStatusSettings.workspaceResourceCheckPassed": {
    "zh-CN": "工作区资源检查通过",
    en: "Workspace resource check passed",
  },
  "settings.serviceStatusSettings.itemsPreventTheBackgroundServiceFromQuitting": {
    "zh-CN": "有事项阻止后台退出",
    en: "Items prevent the background service from quitting",
  },
  "settings.serviceStatusSettings.readingStatusOnThisPageDoesNot": {
    "zh-CN": "本页不会为读取状态而启动工作区。",
    en: "Reading status on this page does not start the workspace.",
  },
  "settings.serviceStatusSettings.running": {
    "zh-CN": "正在执行",
    en: "Running",
  },
  "settings.serviceStatusSettings.sessionValue": {
    "zh-CN": "会话 {value0}",
    en: "Session {value0}",
  },
  "settings.serviceStatusSettings.openConversation": {
    "zh-CN": "打开对话",
    en: "Open conversation",
  },
  "settings.serviceStatusSettings.ongoingGoal": {
    "zh-CN": "持续目标",
    en: "Ongoing goal",
  },
  "settings.serviceStatusSettings.active": {
    "zh-CN": "活动中",
    en: "Active",
  },
  "settings.serviceStatusSettings.paused": {
    "zh-CN": "已暂停",
    en: "Paused",
  },
  "settings.serviceStatusSettings.budgetLimitReached": {
    "zh-CN": "已达预算限制",
    en: "Budget limit reached",
  },
  "settings.serviceStatusSettings.blocked": {
    "zh-CN": "受阻",
    en: "Blocked",
  },
  "settings.serviceStatusSettings.ongoingGoalValue": {
    "zh-CN": "持续目标 · {value0}",
    en: "Ongoing goal · {value0}",
  },
  "settings.serviceStatusSettings.viewGoal": {
    "zh-CN": "查看目标",
    en: "View goal",
  },
  "settings.serviceStatusSettings.viewTask": {
    "zh-CN": "查看任务",
    en: "View task",
  },
  "settings.serviceStatusSettings.queuePaused": {
    "zh-CN": "队列已暂停",
    en: "Queue paused",
  },
  "settings.serviceStatusSettings.queueReady": {
    "zh-CN": "队列可执行",
    en: "Queue ready",
  },
  "settings.serviceStatusSettings.viewQueue": {
    "zh-CN": "查看队列",
    en: "View queue",
  },
  "settings.serviceStatusSettings.requestAwaitingAResponse": {
    "zh-CN": "请求等待回应",
    en: "Request awaiting a response",
  },
  "settings.serviceStatusSettings.operationResultNeedsConfirmation": {
    "zh-CN": "操作结果待确认",
    en: "Operation result needs confirmation",
  },
  "settings.serviceStatusSettings.itWillNotBeResentAutomaticallyCheck": {
    "zh-CN": "不会自动重发；请在所属对话检查发送状态。",
    en: "It will not be resent automatically. Check the send status in its conversation.",
  },
  "settings.serviceStatusSettings.projectOperation": {
    "zh-CN": "项目操作",
    en: "Project operation",
  },
  "settings.serviceStatusSettings.managedProcess": {
    "zh-CN": "受管进程",
    en: "Managed process",
  },
  "settings.serviceStatusSettings.belongsToAnOlderRuntimeVerifyThe": {
    "zh-CN": "属于旧 Runtime，需要核实清理状态",
    en: "Belongs to an older Runtime. Verify the cleanup status.",
  },
  "settings.serviceStatusSettings.resourceCleanupNotConfirmed": {
    "zh-CN": "资源尚未确认清理",
    en: "Resource cleanup not confirmed",
  },
  "settings.serviceStatusSettings.viewProcess": {
    "zh-CN": "查看进程",
    en: "View process",
  },
  "settings.serviceStatusSettings.workspace": {
    "zh-CN": "工作区",
    en: "Workspace",
  },
  "settings.serviceStatusSettings.noWorkspacesAddedYet": {
    "zh-CN": "尚未添加工作区。",
    en: "No workspaces added yet.",
  },
  "settings.coreCapabilitiesSettings.runtimeEnvironment": {
    "zh-CN": "运行环境",
    en: "Runtime environment",
  },
  "settings.coreCapabilitiesSettings.coreConnectionAndCapabilities": {
    "zh-CN": "后台连接与能力",
    en: "Core connection and capabilities",
  },
  "settings.coreCapabilitiesSettings.viewDetails": {
    "zh-CN": "查看详情",
    en: "View details",
  },
  "settings.coreCapabilitiesSettings.runtimeEnvironmentAndFeatureSupportForEach": {
    "zh-CN": "各工作区的运行环境与功能支持。",
    en: "Runtime environment and feature support for each workspace.",
  },
  "settings.coreCapabilitiesSettings.noWorkspaceIsConnectedCapabilitiesHaveNot": {
    "zh-CN": "尚未连接工作区，能力信息尚未读取。",
    en: "No workspace is connected. Capabilities have not been read.",
  },
  "settings.coreCapabilitiesSettings.noWorkspaceHint": {
    "zh-CN": "打开或连接一个项目工作区后，这里会显示对应的功能支持情况。",
    en: "Open or connect a workspace to see its supported capabilities.",
  },
  "settings.coreCapabilitiesSettings.technicalDiagnostics": {
    "zh-CN": "技术诊断信息",
    en: "Technical diagnostics",
  },
  "settings.coreCapabilitiesSettings.workspace": {
    "zh-CN": "工作区",
    en: "Workspace",
  },
  "settings.coreCapabilitiesSettings.coreConnected": {
    "zh-CN": "后台已连接",
    en: "Core connected",
  },
  "settings.coreCapabilitiesSettings.coreDisconnectedPreviousCapabilityInformationMayBe": {
    "zh-CN": "后台未连接，上次能力信息可能已过期。",
    en: "Core disconnected. Previous capability information may be out of date.",
  },
  "settings.coreCapabilitiesSettings.coreExecutable": {
    "zh-CN": "后台程序",
    en: "Core executable",
  },
  "settings.coreCapabilitiesSettings.coreAPIVersion": {
    "zh-CN": "后台接口版本",
    en: "Core API version",
  },
  "settings.coreCapabilitiesSettings.runtimeInstance": {
    "zh-CN": "运行环境",
    en: "Runtime instance",
  },
  "settings.coreCapabilitiesSettings.coreCapabilitiesAreNotAvailableYetCheck": {
    "zh-CN": "尚未取得后台能力信息，连接成功后可查看。",
    en: "Core capabilities are not available yet. Check after connecting.",
  },
  "settings.coreCapabilitiesSettings.sessionsAndConversations": {
    "zh-CN": "会话与对话",
    en: "Sessions and conversations",
  },
  "settings.coreCapabilitiesSettings.conversationExecutionAvailable": {
    "zh-CN": "对话执行可用",
    en: "Conversation execution available",
  },
  "settings.coreCapabilitiesSettings.thisCoreDoesNotProvideConversationExecution": {
    "zh-CN": "当前后台未提供对话执行能力。",
    en: "This Core does not provide conversation execution.",
  },
  "settings.coreCapabilitiesSettings.ongoingGoal": {
    "zh-CN": "持续目标",
    en: "Ongoing goal",
  },
  "settings.coreCapabilitiesSettings.ongoingGoalsAvailable": {
    "zh-CN": "持续目标可用",
    en: "Ongoing goals available",
  },
  "settings.coreCapabilitiesSettings.thisCoreDoesNotProvideOngoingGoals": {
    "zh-CN": "当前后台未提供持续目标能力。",
    en: "This Core does not provide ongoing goals.",
  },
  "settings.coreCapabilitiesSettings.tasksAndInbox": {
    "zh-CN": "任务与收件箱",
    en: "Tasks and inbox",
  },
  "settings.coreCapabilitiesSettings.tasksAndInboxAvailable": {
    "zh-CN": "任务与收件箱可用",
    en: "Tasks and inbox available",
  },
  "settings.coreCapabilitiesSettings.thisCoreDoesNotProvideTasksAnd": {
    "zh-CN": "当前后台未提供任务与收件箱能力。",
    en: "This Core does not provide tasks and inbox.",
  },
  "settings.coreCapabilitiesSettings.managedProcessesAndTerminals": {
    "zh-CN": "受管进程与终端",
    en: "Managed processes and terminals",
  },
  "settings.coreCapabilitiesSettings.managedProcessesAndTerminalsAvailable": {
    "zh-CN": "受管进程与终端可用",
    en: "Managed processes and terminals available",
  },
  "settings.coreCapabilitiesSettings.thisCoreIsNotConnectedToRuntime": {
    "zh-CN": "后台未连接运行环境，受管进程与终端暂不可用。",
    en: "This Core is not connected to Runtime. Managed processes and terminals are unavailable.",
  },
  "settings.coreCapabilitiesSettings.thisCoreDoesNotProvideFullManaged": {
    "zh-CN": "当前后台未提供完整的受管进程能力，请升级版本。",
    en: "This Core does not provide full managed process support. Use a Core that supports it.",
  },
  "settings.coreCapabilitiesSettings.subtaskExecution": {
    "zh-CN": "子任务执行",
    en: "Subtask execution",
  },
  "settings.coreCapabilitiesSettings.coreSchedulesSubtasksAndReturnsTheirProgress": {
    "zh-CN": "后台自动安排子任务，并统一返回进度与交付结果。",
    en: "Core schedules subtasks and returns their progress and results together.",
  },
  "settings.coreCapabilitiesSettings.thisCoreDoesNotProvideTheUnified": {
    "zh-CN": "当前后台未提供统一子任务接口，可查看兼容任务历史。",
    en: "This Core does not provide the unified subtask API. Compatible task history can still be read.",
  },
  "settings.spaceReclamation.coreHasNotFinishedDrainingCheckExecution": {
    "zh-CN": "后台仍在收尾中，请先检查运行与资源状态。",
    en: "Core has not finished draining. Check execution and resource status.",
  },
  "settings.spaceReclamation.newWorkIsNoLongerAccepted": {
    "zh-CN": "已停止接收新工作。",
    en: "New work is no longer accepted.",
  },
  "settings.spaceReclamation.reclamationResultsAreIncompleteVerifyTheSpace": {
    "zh-CN": "回收结果不完整，实际释放空间待确认。",
    en: "Reclamation results are incomplete. Verify the space actually freed.",
  },
  "settings.spaceReclamation.theMaintenanceResultNeedsVerificationItWill": {
    "zh-CN": "维护结果待确认，不会自动重发，暂无法确认已释放空间。",
    en: "The maintenance result needs verification. It will not be resent automatically, and freed space is not confirmed.",
  },
  "settings.spaceReclamation.maintainingStorage": {
    "zh-CN": "正在处理空间维护…",
    en: "Maintaining storage…",
  },
  "settings.spaceReclamation.thePreviousMaintenanceResultNeedsVerificationIt": {
    "zh-CN": "上次维护结果待确认，不会自动重发。",
    en: "The previous maintenance result needs verification. It will not be resent automatically.",
  },
  "settings.spaceReclamation.reclaimStorage": {
    "zh-CN": "空间回收",
    en: "Reclaim storage",
  },
  "settings.spaceReclamation.reclaimUnusedAttachmentsAndKeepChatHistory": {
    "zh-CN": "回收不再使用的附件，保留聊天历史。",
    en: "Reclaim unused attachments and keep chat history.",
  },
  "settings.spaceReclamation.manageStorage": {
    "zh-CN": "管理空间",
    en: "Manage storage",
  },
  "settings.spaceReclamation.manageStorageValue": {
    "zh-CN": "管理空间 · {value0}",
    en: "Manage storage · {value0}",
  },
  "settings.spaceReclamation.stopTheBackgroundServiceAndReconnectAfter": {
    "zh-CN": "维护完成后需停止后台并重新连接。",
    en: "Stop the background service and reconnect after maintenance.",
  },
  "settings.spaceReclamation.acceptingWork": {
    "zh-CN": "工作接收",
    en: "Accepting work",
  },
  "settings.spaceReclamation.acceptNewWork": {
    "zh-CN": "接收新工作",
    en: "Accept new work",
  },
  "settings.spaceReclamation.stoppingEntersMaintenanceMode": {
    "zh-CN": "停止后进入维护状态。",
    en: "Stopping enters maintenance mode.",
  },
  "settings.spaceReclamation.stopAcceptingWork": {
    "zh-CN": "停止接收",
    en: "Stop accepting work",
  },
  "settings.spaceReclamation.attachments": {
    "zh-CN": "附件",
    en: "Attachments",
  },
  "settings.spaceReclamation.unreferencedAttachments": {
    "zh-CN": "未引用附件",
    en: "Unreferenced attachments",
  },
  "settings.spaceReclamation.reclaimAfterStoppingNewWorkChatHistory": {
    "zh-CN": "停止接收后可回收，保留聊天历史。",
    en: "Reclaim after stopping new work. Chat history is retained.",
  },
  "settings.spaceReclamation.reclaimStorage2": {
    "zh-CN": "回收空间",
    en: "Reclaim storage",
  },
  "settings.mobileSettings.networkStatusUnknown": {
    "zh-CN": "网络状态无法确认（{code}）。请检查本机 Tailscale 后重新检测；不会自动改用公网。",
    en: "The network status could not be confirmed ({code}). Check Tailscale on this computer, then try again. Public access will not be enabled automatically.",
  },
  "settings.mobileSettings.confirmDeviceLabel": {
    "zh-CN": "确认设备 {device}",
    en: "Confirm device {device}",
  },
  "settings.mobileSettings.authorizeDeviceLabel": {
    "zh-CN": "授权设备 {device}",
    en: "Authorize device {device}",
  },
  "settings.mobileSettings.tailscaleVersionValue": {
    "zh-CN": "Tailscale 版本：{version}",
    en: "Tailscale version: {version}",
  },
  "settings.mobileSettings.entryAddress": {
    "zh-CN": "入口：{origin}",
    en: "Entry: {origin}",
  },
  "settings.mobileSettings.savedScopeValue": {
    "zh-CN": "已保存范围：{scope}",
    en: "Saved scope: {scope}",
  },
  "settings.mobileSettings.funnelPorts": {
    "zh-CN": "本机 Funnel 允许端口：{ports}；不代表公网验证通过。",
    en: "Allowed local Funnel ports: {ports}. This does not verify public access.",
  },
  "settings.mobileSettings.reconciliationReview": {
    "zh-CN": "中断操作待确认：{status}。请在下方选择恢复或移除。",
    en: "Interrupted operation review: {status}. Confirm restore or removal below.",
  },
  "settings.mobileSettings.httpsOrigin": {
    "zh-CN": "HTTPS 来源",
    en: "HTTPS origin",
  },
  "settings.trajectorySettings.recordTurn": {
    "zh-CN": "轮次 {turn}",
    en: "Turn {turn}",
  },
  "settings.trajectorySettings.recordHarness": {
    "zh-CN": "Harness {version}",
    en: "Harness {version}",
  },
  "settings.trajectorySettings.recordEvent": {
    "zh-CN": "事件 {event}",
    en: "Event: {event}",
  },
  "settings.trajectorySettings.recordEventTime": {
    "zh-CN": "事件发生 {date}",
    en: "Event time: {date}",
  },
  "settings.trajectorySettings.recordAgentDuration": {
    "zh-CN": "Agent 执行耗时（含工具/等待）{duration}",
    en: "Agent duration (including tools and waiting): {duration}",
  },
  "settings.trajectorySettings.recordModelDuration": {
    "zh-CN": "模型调用耗时（含网络/重试）{duration}",
    en: "Model call duration (including network and retries): {duration}",
  },
  "settings.trajectorySettings.recordCreatedDetails": {
    "zh-CN": "记录创建 {date} · {size} · 已尝试 {attempts, number} 次",
    en: "Created {date} · {size} · {attempts, plural, one {# attempt} other {# attempts}}",
  },
  "settings.trajectorySettings.recordUploadTime": {
    "zh-CN": "上传成功 {date}",
    en: "Uploaded: {date}",
  },
  "settings.trajectorySettings.recordNextAttempt": {
    "zh-CN": "下次尝试 {date}",
    en: "Next attempt: {date}",
  },
  "settings.trajectorySettings.configurationInstructions": {
    "zh-CN":
      "编辑配置文件的 [trajectory] 后运行 areal trajectory sync-config --config 配置文件路径。",
    en: "Edit [trajectory] in the configuration file, then run areal trajectory sync-config --config CONFIG_FILE_PATH.",
  },
  "settings.serviceStatusSettings.starting": {
    "zh-CN": "{count, number} 个工作区正在启动。",
    en: "{count, plural, one {# workspace is starting.} other {# workspaces are starting.}}",
  },
  "settings.serviceStatusSettings.remainingResources": {
    "zh-CN": "{count, number} 个未清理资源",
    en: "{count, plural, one {# resource not cleaned up} other {# resources not cleaned up}}",
  },
  "settings.serviceStatusSettings.unresolvedTools": {
    "zh-CN": "{count, number} 项工具执行结果待确认。",
    en: "{count, plural, one {# tool execution result needs confirmation.} other {# tool execution results need confirmation.}}",
  },
  "settings.serviceStatusSettings.compactions": {
    "zh-CN": "{count, number} 项上下文压缩进行中。",
    en: "{count, plural, one {# context compaction is in progress.} other {# context compactions are in progress.}}",
  },
  "settings.serviceStatusSettings.workgroups": {
    "zh-CN": "{count, number} 个子任务组尚未结算。",
    en: "{count, plural, one {# subtask group is not settled.} other {# subtask groups are not settled.}}",
  },
  "settings.serviceStatusSettings.taskSummary": {
    "zh-CN":
      "{kind, select, scheduled {定时任务} other {后台任务}} · {state, select, paused {已暂停，需要手动恢复} running {执行中} next {下次运行 {date}} other {当前未执行}}",
    en: "{kind, select, scheduled {Scheduled task} other {Background task}} · {state, select, paused {Paused. Resume manually.} running {Running} next {Next run: {date}} other {Not running}}",
  },
  "settings.spaceReclamation.reclaimedStorage": {
    "zh-CN":
      "已回收 {reclaimed, number} B（{attachments, number} 个附件），保留 {retained, number} B。",
    en: "Reclaimed {reclaimed, number} B from {attachments, plural, one {# attachment} other {# attachments}}. Retained {retained, number} B.",
  },
  "settings.usageDashboard.durationZero": {
    "zh-CN": "0 分钟",
    en: "0 minutes",
  },
  "settings.usageDashboard.durationUnderMinute": {
    "zh-CN": "不足 1 分钟",
    en: "Less than 1 minute",
  },
  "settings.usageDashboard.durationMinutes": {
    "zh-CN": "{minutes, number} 分钟",
    en: "{minutes, plural, one {# minute} other {# minutes}}",
  },
  "settings.usageDashboard.durationHoursMinutes": {
    "zh-CN": "{hours, number} 小时 {minutes, number} 分",
    en: "{hours, plural, one {# hour} other {# hours}} {minutes, plural, one {# minute} other {# minutes}}",
  },
  "settings.usageDashboard.undatedTokensNote": {
    "zh-CN": "累计包含 {count, number} 个日期未知的历史 Token；每日统计不包含这些记录。",
    en: "Totals include {count, plural, one {# historical token} other {# historical tokens}} with unknown dates. They are excluded from daily totals.",
  },
  "settings.usageDashboard.callCount": {
    "zh-CN": "{count, number} 次",
    en: "{count, plural, one {# call} other {# calls}}",
  },
  "settings.usageDashboard.timeMethod": {
    "zh-CN": "从 {since} 起记录应用在前台且有操作的时间，锁屏、睡眠和后台不计。",
    en: "Since {since}, counts time the app is in the foreground and in use. Locked, sleeping, and background time is excluded.",
  },
  "settings.usageDashboard.tokenMethod": {
    "zh-CN":
      "Token 为输入与输出之和，缓存输入已包含在输入中。{count, number} Token 日期未知，只计入累计。",
    en: "Tokens are input plus output; cached input is already counted in input. {count, plural, one {# token} other {# tokens}} with unknown dates count only toward totals.",
  },
  "settings.usageDashboard.skillMethod": {
    "zh-CN":
      "Skills 调用指成功读取 SKILL.md 入口的次数。{count, number} 次日期未知。数据只存在本机。",
    en: "A skill call is a successful read of a SKILL.md entry. {count, plural, one {# call has an unknown date.} other {# calls have unknown dates.}} Data stays on this computer.",
  },
  "settings.mobileSettings.networkDiagnostic.funnelCapabilityUnknown": {
    "zh-CN": "无法确认本机 Funnel 端口能力，未做公网配置，请联系管理员。",
    en: "Funnel port support could not be confirmed on this computer. No public access was configured. Contact your administrator.",
  },
  "settings.mobileSettings.networkDiagnostic.funnelPortDenied": {
    "zh-CN": "本机没有此端口的 Funnel 授权。私人入口仍可恢复或移除。",
    en: "This computer is not authorized to use Funnel on this port. You can still restore or remove the private entry.",
  },
  "settings.mobileSettings.networkDiagnostic.unsupportedFunnelPort": {
    "zh-CN": "Funnel 仅支持 443、8443 或 10000；请先创建合适端口的私人映射。",
    en: "Funnel supports only ports 443, 8443, and 10000. Create a private mapping on a supported port first.",
  },
  "settings.mobileSettings.networkDiagnostic.publicConfirmationRequired": {
    "zh-CN": "请再次明确确认将此 Remote 入口公开到互联网。",
    en: "Confirm again that you want to make this Remote entry public on the internet.",
  },
  "settings.mobileSettings.networkDiagnostic.unavailable": {
    "zh-CN": "未找到 Tailscale CLI，请先在本机安装并确认可用后重试。",
    en: "Tailscale CLI was not found. Install it on the host and confirm that the command works, then check again.",
  },
  "settings.mobileSettings.networkDiagnostic.unsupportedVersion": {
    "zh-CN": "Tailscale 版本不支持已验证的持久 Serve 配置。请升级到稳定版 1.52.0 或更新版本。",
    en: "This Tailscale version does not support the verified persistent Serve configuration. Upgrade to stable version 1.52.0 or later.",
  },
  "settings.mobileSettings.networkDiagnostic.notLoggedIn": {
    "zh-CN": "本机尚未登录 Tailscale，请先登录后重新检测。",
    en: "The host is not signed in to Tailscale. Sign in through Tailscale, then check again.",
  },
  "settings.mobileSettings.networkDiagnostic.httpsDisabled": {
    "zh-CN": "tailnet 未启用本机 HTTPS，请联系管理员检查设置。",
    en: "HTTPS is not enabled for this host in the tailnet. Ask your tailnet administrator to check the HTTPS settings.",
  },
  "settings.mobileSettings.networkDiagnostic.httpsUnknown": {
    "zh-CN": "无法确认 HTTPS 能力。请检查 Tailscale 登录和 HTTPS 设置。",
    en: "HTTPS support could not be confirmed. Check the Tailscale sign-in and HTTPS settings.",
  },
  "settings.mobileSettings.networkDiagnostic.mappingCollision": {
    "zh-CN": "HTTPS 端口已有其他配置。请保留它，选择其他空闲端口。",
    en: "This HTTPS port already has another configuration. Keep it and choose an available port.",
  },
  "settings.mobileSettings.networkDiagnostic.mappingExists": {
    "zh-CN": "本应用已有映射记录。请先检测，再恢复或移除。",
    en: "This app already has a saved mapping. Check it first, then restore or remove it.",
  },
  "settings.mobileSettings.networkDiagnostic.mappingChanged": {
    "zh-CN": "映射已被外部修改，本应用不会覆盖，请在 Tailscale 检查后重试。",
    en: "The mapping was changed outside this app. It will not be overwritten or deleted. Check the configuration in Tailscale, then try again.",
  },
  "settings.mobileSettings.networkDiagnostic.mappingAbsent": {
    "zh-CN": "已记录的映射不再存在。请移除旧记录，再创建新方案。",
    en: "The saved mapping no longer exists. Remove the old record, then create a new plan.",
  },
  "settings.mobileSettings.networkDiagnostic.listenerDrift": {
    "zh-CN": "Remote 监听器与映射端口不一致。请关闭 Remote、移除旧映射后重新启用。",
    en: "The Remote listener and mapping ports do not match. Turn off Remote, remove the old mapping, then enable it again.",
  },
  "settings.mobileSettings.networkDiagnostic.unverifiedListener": {
    "zh-CN": "Remote 入口已离线。请先在此页启用 Remote。",
    en: "The Remote entry is offline. Enable Remote on this page first.",
  },
  "settings.mobileSettings.networkDiagnostic.networkChanged": {
    "zh-CN": "本机网络身份、登录或 HTTPS 状态已变化，请重新检测映射。",
    en: "The host network identity, sign-in, or HTTPS status has changed. Check again and review the mapping.",
  },
  "settings.mobileSettings.networkDiagnostic.cleanupPending": {
    "zh-CN": "映射撤销尚未完成。入口未发布；请检查 Tailscale 后重试移除。",
    en: "Mapping removal is incomplete. The entry is not published. Check Tailscale, then try removing it again.",
  },
  "settings.mobileSettings.networkDiagnostic.reconciliationRequired": {
    "zh-CN": "映射操作尚待确认，请明确选择恢复或移除。",
    en: "The mapping operation needs review. Confirm whether to restore or remove it.",
  },
  "settings.mobileSettings.networkDiagnostic.persistenceFailed": {
    "zh-CN": "网络状态未能保存。请检查系统安全存储和磁盘，再恢复或移除映射。",
    en: "The network state could not be saved. Check system secure storage and disk space, then restore or remove the mapping.",
  },
  "settings.mobileSettings.networkDiagnostic.cliFailed": {
    "zh-CN": "Tailscale 命令未完成。请检查本机 Tailscale 状态，再恢复或移除映射。",
    en: "The Tailscale command did not complete. Check Tailscale on this computer, then restore or remove the mapping.",
  },
  "settings.mobileSettings.networkDiagnostic.timeout": {
    "zh-CN": "Tailscale 检测超时。请检查本机服务后重试。",
    en: "The Tailscale check timed out. Check the local service and try again.",
  },
  "settings.mobileSettings.networkDiagnostic.staleProposal": {
    "zh-CN": "网络方案已失效。请重新生成方案并确认。",
    en: "The network plan has expired. Generate a new plan and confirm it.",
  },
  "settings.mobileSettings.networkDiagnostic.invalidOrigin": {
    "zh-CN":
      "请输入规范的 HTTPS origin，例如 https://remote.example.org；不要包含路径、结尾斜杠、凭据、查询或 fragment。",
    en: "Enter an HTTPS origin such as https://remote.example.org, without a path, trailing slash, credentials, query, or fragment.",
  },
  "settings.mobileSettings.networkDiagnostic.invalidPort": {
    "zh-CN": "请输入 1–65535 范围内的整数 HTTPS 端口。",
    en: "Enter an integer HTTPS port from 1 to 65535.",
  },
  "settings.mobileSettings.networkLogin.loggedIn": {
    "zh-CN": "本机已登录；手机状态尚未验证。",
    en: "The host is signed in. Phone access has not been verified.",
  },
  "settings.mobileSettings.networkLogin.notLoggedIn": {
    "zh-CN": "本机尚未登录，请在 Tailscale 登录后重新检测。",
    en: "The host is not signed in. Sign in through Tailscale, then check again.",
  },
  "settings.mobileSettings.networkLogin.approvalRequired": {
    "zh-CN": "本机需要管理员批准，请在 Tailscale 完成后重新检测。",
    en: "The host requires administrator approval. Complete approval in Tailscale, then check again.",
  },
  "settings.mobileSettings.networkLogin.stopped": {
    "zh-CN": "本机 Tailscale 已停止，请启动服务后重新检测。",
    en: "Tailscale is stopped on the host. Start the local Tailscale service, then check again.",
  },
  "settings.mobileSettings.networkLogin.starting": {
    "zh-CN": "本机 Tailscale 正在启动，请稍后重新检测。",
    en: "Tailscale is starting on the host. Check again shortly.",
  },
  "settings.mobileSettings.networkLogin.unknown": {
    "zh-CN": "无法确认本机 Tailscale 登录状态，请检查后重新检测。",
    en: "The host Tailscale sign-in status could not be confirmed. Check it on this computer, then try again.",
  },
  "settings.trajectorySettings.recordStatus.pending": {
    "zh-CN": "待上传",
    en: "Pending upload",
  },
  "settings.trajectorySettings.recordStatus.uploading": {
    "zh-CN": "上传中",
    en: "Uploading",
  },
  "settings.trajectorySettings.recordStatus.failed": {
    "zh-CN": "上传失败",
    en: "Upload failed",
  },
  "settings.trajectorySettings.recordStatus.evicted": {
    "zh-CN": "已淘汰",
    en: "Evicted",
  },
  "settings.trajectorySettings.captureState.disabled": {
    "zh-CN": "已关闭",
    en: "Off",
  },
  "settings.trajectorySettings.captureState.ready": {
    "zh-CN": "就绪",
    en: "Ready",
  },
  "settings.trajectorySettings.captureState.degraded": {
    "zh-CN": "需要检查",
    en: "Needs attention",
  },
  "settings.trajectorySettings.captureState.invalid": {
    "zh-CN": "配置无效",
    en: "Invalid configuration",
  },
  "settings.trajectorySettings.noRecords": {
    "zh-CN": "暂无记录",
    en: "No records",
  },
  "settings.trajectorySettings.unknownDuration": {
    "zh-CN": "未知",
    en: "Unknown",
  },
  "settings.trajectorySettings.staleResult": {
    "zh-CN": "上次读取结果可能已过期。",
    en: "The last result may be out of date.",
  },
  "settings.trajectorySettings.recentModelRecords": {
    "zh-CN": "最近 {value0, number} 条记录；包含请求准备、网络、排队与重试耗时。",
    en: "The latest {value0, plural, one {# record} other {# records}}, including request preparation, network, queueing, and retries.",
  },
  "settings.trajectorySettings.retryLimits": {
    "zh-CN": "最多重试 {value0, number} 次 · 上传间隔 {value1} · 内存上限 {value2}",
    en: "Up to {value0, plural, one {# retry} other {# retries}} · Upload interval {value1} · Memory limit {value2}",
  },
  "settings.usageDashboard.activeDays": {
    "zh-CN": "{value0, number} 个活跃日",
    en: "{value0, plural, one {# active day} other {# active days}}",
  },
  "settings.usageDashboard.streakDays": {
    "zh-CN": "{value0, number} 天",
    en: "{value0, plural, one {# day} other {# days}}",
  },
  "settings.usageDashboard.longestStreak": {
    "zh-CN": "最长连续 {value0, number} 天",
    en: "Longest streak: {value0, plural, one {# day} other {# days}}",
  },
  "settings.usageDashboard.reportedTurns": {
    "zh-CN": "{value0, number} 轮已报告用量",
    en: "{value0, plural, one {# turn with reported usage} other {# turns with reported usage}}",
  },
  "settings.usageDashboard.skillCount": {
    "zh-CN": "{value0, number} 个 Skills",
    en: "{value0, plural, one {# skill} other {# skills}}",
  },
  "settings.usageDashboard.calendarDaySummary": {
    "zh-CN": "{value0}，使用 {value1}，{value2, number} Token，{value3, number} 次 Skills 调用",
    en: "{value0}, used for {value1}, {value2, plural, one {# token} other {# tokens}}, {value3, plural, one {# skill call} other {# skill calls}}",
  },
  "settings.serviceStatusSettings.workspaceActivity": {
    "zh-CN": "活动轮次 {value0, number} · 持续目标 {value1, number} · 任务 {value2, number}",
    en: "{value0, plural, one {# active turn} other {# active turns}} · {value1, plural, one {# ongoing goal} other {# ongoing goals}} · {value2, plural, one {# task} other {# tasks}}",
  },
  "settings.serviceStatusSettings.queueActivity": {
    "zh-CN": "待发送 {value0, number} · 执行中 {value1, number}",
    en: "{value0, plural, one {# pending} other {# pending}} · {value1, plural, one {# running} other {# running}}",
  },
  "settings.trajectorySettings.lastChecked": {
    "zh-CN": "{stale, select, true {上次读取：{time}（可能已过期）} other {上次读取：{time}}}",
    en: "{stale, select, true {Last checked: {time} (may be out of date)} other {Last checked: {time}}}",
  },
  "settings.mobileSettings.scopeEntryPlan": {
    "zh-CN": "入口：{origin} · {source} → {destination}",
    en: "Entry: {origin} · {source} → {destination}",
  },
  "settings.usageDashboard.tokens": {
    "zh-CN": "Token",
    en: "Tokens",
  },
  "settings.mobileConnect.intro": {
    "zh-CN": "用 iPhone 或其他浏览器继续电脑上的工作。",
    en: "Continue your work from an iPhone or another browser.",
  },
  "settings.mobileConnect.notSetUp": {
    "zh-CN": "还没有开启手机连接",
    en: "Phone connection is off",
  },
  "settings.mobileConnect.notSetUpDescription": {
    "zh-CN": "开启内网连接后，在 AReaL Remote App 中扫码添加手机。",
    en: "Enable a private network connection, then scan in the AReaL Remote app to add your phone.",
  },
  "settings.mobileConnect.notSetUpHostedDescription": {
    "zh-CN": "将通过默认托管中继（{host}）连接，点一下即可完成登记并生成手机配对二维码。",
    en: "Connects through the default hosted relay ({host}). One click enrolls this computer and shows a pairing QR code.",
  },
  "settings.mobileConnect.notSetUpSignInDescription": {
    "zh-CN":
      "登录 Bot 账号即可自动开启默认托管中继（{host}），无需自建或手填地址；也可在下方改用本机局域网中继。",
    en: "Sign in to your Bot account to enable the default hosted relay ({host}) with zero setup, or choose local LAN relay below.",
  },
  "settings.mobileConnect.enableHostedAndAdd": {
    "zh-CN": "开启并添加手机",
    en: "Enable and add phone",
  },
  "settings.mobileConnect.enablingHosted": {
    "zh-CN": "正在连接托管中继…",
    en: "Connecting to hosted relay…",
  },
  "settings.mobileConnect.signInToEnable": {
    "zh-CN": "登录 Bot 账号开启手机连接",
    en: "Sign in to Bot account to connect",
  },
  "settings.mobileConnect.signInModeLogin": {
    "zh-CN": "登录已有账号",
    en: "Sign in",
  },
  "settings.mobileConnect.signInModeRegister": {
    "zh-CN": "注册新账号",
    en: "Create account",
  },
  "settings.mobileConnect.signInUsername": {
    "zh-CN": "用户名",
    en: "Username",
  },
  "settings.mobileConnect.signInPassword": {
    "zh-CN": "密码",
    en: "Password",
  },
  "settings.mobileConnect.signInSubmit": {
    "zh-CN": "登录并开启手机连接",
    en: "Sign in and enable",
  },
  "settings.mobileConnect.registerSubmit": {
    "zh-CN": "注册并开启手机连接",
    en: "Register and enable",
  },
  "settings.mobileConnect.signingIn": {
    "zh-CN": "正在验证账号…",
    en: "Signing in…",
  },
  "settings.mobileConnect.signInCancel": {
    "zh-CN": "取消",
    en: "Cancel",
  },
  "settings.mobileConnect.signInUnavailable": {
    "zh-CN": "当前界面暂不支持内联登录，请前往 Bot 工作台登录账号后返回开启。",
    en: "Inline sign-in is unavailable here. Sign in from the Bot workbench and return to enable.",
  },
  "settings.mobileConnect.migratedRescanNotice": {
    "zh-CN": "已自动从本机中继切换至默认托管中继，请用手机重新扫码或更新连接链接。",
    en: "Automatically switched from local relay to the default hosted relay. Scan the new QR code or update the link on your phone.",
  },
  "settings.mobileConnect.migratedSignInNotice": {
    "zh-CN":
      "原默认本机中继已暂停，登录 Bot 账号即可切换至更稳定的默认托管中继；如需继续使用本机中继，可在下方“中继方式与高级选项”重新开启。",
    en: "The previous default local relay has been paused. Sign in to your Bot account to switch to the hosted relay, or re-enable local relay in the options below.",
  },
  "settings.mobileConnect.hostedRelayOfflineDescription": {
    "zh-CN":
      "无法连接默认托管中继（{host}），请确认已接入公司网络或开启 VPN；同局域网下也可临时切回本机中继。",
    en: "Cannot reach the default hosted relay ({host}). Confirm corporate network or VPN access, or switch temporarily to local LAN relay.",
  },
  "settings.mobileConnect.ready": {
    "zh-CN": "手机可以连接",
    en: "Phones can connect",
  },
  "settings.mobileConnect.readyViaRelay": {
    "zh-CN": "通过中继 {host} · 已连接",
    en: "Through relay {host} · Connected",
  },
  "settings.mobileConnect.readyViaDirect": {
    "zh-CN": "通过 {host} 直接连接",
    en: "Directly through {host}",
  },
  "settings.mobileConnect.relayOffline": {
    "zh-CN": "中继未连接",
    en: "Relay is not connected",
  },
  "settings.mobileConnect.relayOfflineDescription": {
    "zh-CN": "正在重试连接 {host}。一直连不上时，检查中继服务或网络。",
    en: "Retrying {host}. If it keeps failing, check the relay service or your network.",
  },
  "settings.mobileConnect.localOnlyDescription": {
    "zh-CN": "手机需要中继。在下方填入中继地址即可。",
    en: "Phones need a relay. Enter a relay address below.",
  },
  "settings.mobileConnect.addDevice": {
    "zh-CN": "添加设备",
    en: "Add device",
  },
  "settings.mobileConnect.relayOrigin": {
    "zh-CN": "中继地址",
    en: "Relay address",
  },
  "settings.mobileConnect.enrollmentCode": {
    "zh-CN": "注册码（管理员提供，只用一次）",
    en: "Enrollment code (from your admin, single use)",
  },
  "settings.mobileConnect.enrollmentCodePlaceholder": {
    "zh-CN": "首次登记时粘贴",
    en: "Paste for first enrollment",
  },
  "settings.mobileConnect.enrolling": {
    "zh-CN": "正在登记中继…",
    en: "Enrolling relay…",
  },
  "settings.mobileConnect.enrolled": {
    "zh-CN": "已登记中继 {host}，注册码已使用，无需再次填写。",
    en: "Enrolled with {host}. Your enrollment code has been used; you do not need to enter it again.",
  },
  "settings.mobileConnect.localInvitationDescription": {
    "zh-CN": "此二维码仅供这台电脑的浏览器使用。连接手机需先登记中继或配置 HTTPS。",
    en: "This code works only in a browser on this computer. To connect a phone, enroll a relay or configure HTTPS first.",
  },
  "settings.mobileConnect.waitingLocal": {
    "zh-CN": "正在等待本机浏览器 · {time} 后失效",
    en: "Waiting for a local browser · Expires in {time}",
  },
  "settings.mobileConnect.turnOn": {
    "zh-CN": "开启手机连接",
    en: "Turn on phone connection",
  },
  "settings.mobileConnect.requestTitle": {
    "zh-CN": "“{device}”请求连接",
    en: "“{device}” wants to connect",
  },
  "settings.mobileConnect.requestDescription": {
    "zh-CN": "确认后即可访问你选择的项目。",
    en: "It can access only the projects you choose after you review it.",
  },
  "settings.mobileConnect.reviewRequest": {
    "zh-CN": "确认并授权",
    en: "Review",
  },
  "settings.mobileConnect.devices": {
    "zh-CN": "设备",
    en: "Devices",
  },
  "settings.mobileConnect.activeCount": {
    "zh-CN": "{count, number} 台可用",
    en: "{count, plural, one {# active} other {# active}}",
  },
  "settings.mobileConnect.noDevices": {
    "zh-CN": "还没有设备。开启手机连接后点“添加设备”。",
    en: "No devices yet. Turn on phone connection, then choose Add device.",
  },
  "settings.mobileConnect.projectCount": {
    "zh-CN": "{count, number} 个项目",
    en: "{count, plural, one {# project} other {# projects}}",
  },
  "settings.mobileConnect.online": {
    "zh-CN": "在线",
    en: "Online",
  },
  "settings.mobileConnect.lastSeen": {
    "zh-CN": "最近连接 {time}",
    en: "Last connected {time}",
  },
  "settings.mobileConnect.pairedAt": {
    "zh-CN": "{time} 配对",
    en: "Paired {time}",
  },
  "settings.mobileConnect.revokedAt": {
    "zh-CN": "{time} 撤销",
    en: "Revoked {time}",
  },
  "settings.mobileConnect.deviceActions": {
    "zh-CN": "{device} 的更多操作",
    en: "More actions for {device}",
  },
  "settings.mobileConnect.editAccess": {
    "zh-CN": "修改项目与权限",
    en: "Edit projects and access",
  },
  "settings.mobileConnect.editAccessTitle": {
    "zh-CN": "{device} 的项目与权限",
    en: "Projects and access for {device}",
  },
  "settings.mobileConnect.editAccessDescription": {
    "zh-CN": "保存后这台设备会重新连接。",
    en: "The device reconnects after you save.",
  },
  "settings.mobileConnect.rename": {
    "zh-CN": "重命名",
    en: "Rename",
  },
  "settings.mobileConnect.renameDescription": {
    "zh-CN": "名称只显示在这台电脑上。",
    en: "The name appears only on this computer.",
  },
  "settings.mobileConnect.deviceName": {
    "zh-CN": "设备名称",
    en: "Device name",
  },
  "settings.mobileConnect.copyReconnectLink": {
    "zh-CN": "复制重连链接",
    en: "Copy reconnect link",
  },
  "settings.mobileConnect.revokeTitle": {
    "zh-CN": "撤销 {device} 的访问？",
    en: "Revoke access for {device}?",
  },
  "settings.mobileConnect.revokeDescription": {
    "zh-CN": "这台设备会立即断开，需重新配对。已下载的内容无法追回。",
    en: "The device disconnects now and must pair again. Content it already downloaded can't be recalled.",
  },
  "settings.mobileConnect.revokedDevices": {
    "zh-CN": "已撤销的设备（{count, number}）",
    en: "Revoked devices ({count, number})",
  },
  "settings.mobileConnect.forgetRevoked": {
    "zh-CN": "清除记录",
    en: "Clear records",
  },
  "settings.mobileConnect.cancel": {
    "zh-CN": "取消",
    en: "Cancel",
  },
  "settings.mobileConnect.save": {
    "zh-CN": "保存",
    en: "Save",
  },
  "settings.mobileConnect.advancedNetwork": {
    "zh-CN": "高级网络设置",
    en: "Advanced network settings",
  },
  "settings.mobileConnect.directEntry": {
    "zh-CN": "本机入口",
    en: "Local entry",
  },
  "settings.mobileConnect.directEntryDescription": {
    "zh-CN": "不经中继，由这台电脑直接提供连接，需配合 Tailscale 或 HTTPS。",
    en: "Serve connections directly from this computer without a relay. Requires Tailscale or HTTPS.",
  },
  "settings.mobileConnect.stepScan": {
    "zh-CN": "扫码",
    en: "Scan",
  },
  "settings.mobileConnect.stepReview": {
    "zh-CN": "确认",
    en: "Review",
  },
  "settings.mobileConnect.stepDone": {
    "zh-CN": "完成",
    en: "Done",
  },
  "settings.mobileConnect.scanTitle": {
    "zh-CN": "用手机扫描二维码",
    en: "Scan the code with your phone",
  },
  "settings.mobileConnect.scanDescription": {
    "zh-CN": "用 AReaL App 或手机相机扫码，也可以复制下方链接。",
    en: "Scan with the AReaL app or your phone camera, or copy the link below.",
  },
  "settings.mobileConnect.waiting": {
    "zh-CN": "正在等待手机 · {time} 后失效",
    en: "Waiting for your phone · Expires in {time}",
  },
  "settings.mobileConnect.generating": {
    "zh-CN": "正在生成二维码…",
    en: "Generating code…",
  },
  "settings.mobileConnect.regenerate": {
    "zh-CN": "重新生成",
    en: "Generate again",
  },
  "settings.mobileConnect.copied": {
    "zh-CN": "已复制",
    en: "Copied",
  },
  "settings.mobileConnect.reviewTitle": {
    "zh-CN": "允许“{device}”连接？",
    en: "Allow “{device}” to connect?",
  },
  "settings.mobileConnect.reviewDescription": {
    "zh-CN": "这台设备能看到所选项目里的会话，并按所选权限操作。",
    en: "This device can see conversations in the selected projects and act with the chosen access.",
  },
  "settings.mobileConnect.fingerprintHint": {
    "zh-CN": "确认手机上显示的是同一串字符",
    en: "Check that your phone shows the same characters",
  },
  "settings.mobileConnect.projects": {
    "zh-CN": "可以访问的项目",
    en: "Projects it can access",
  },
  "settings.mobileConnect.allProjects": {
    "zh-CN": "全部项目（自动包含后续新增项目）",
    en: "All projects (automatically includes future projects)",
  },
  "settings.mobileConnect.allProjectsShort": {
    "zh-CN": "全部项目",
    en: "All projects",
  },
  "settings.mobileConnect.viewOnlyDescription": {
    "zh-CN": "看会话和进度",
    en: "See conversations and progress",
  },
  "settings.mobileConnect.canOperateDescription": {
    "zh-CN": "还能发送、停止、回答",
    en: "Also send, stop and answer",
  },
  "settings.mobileConnect.canManage": {
    "zh-CN": "允许管理",
    en: "Allow managing",
  },
  "settings.mobileConnect.canManageDescription": {
    "zh-CN": "还能改项目设置、插件和定时任务",
    en: "Also change project settings, plugins and scheduled tasks",
  },
  "settings.mobileConnect.doneTitle": {
    "zh-CN": "“{device}”已连接",
    en: "“{device}” is connected",
  },
  "settings.mobileConnect.doneDescription": {
    "zh-CN": "它已出现在设备列表里。",
    en: "It now appears in your device list.",
  },
  "settings.mobileConnect.connected": {
    "zh-CN": "已连接",
    en: "Connected",
  },
  "settings.mobileConnect.pendingOperationTitle": {
    "zh-CN": "上次手机连接操作结果尚未确认",
    en: "Last mobile connection change is unconfirmed",
  },
  "settings.mobileConnect.pendingOperationDescription": {
    "zh-CN": "原请求 {requestId}… 仍在确认，完成前无法发起新的手机连接更改。",
    en: "Request {requestId}… is still being confirmed. Wait before starting another mobile connection change.",
  },
  "settings.mobileConnect.checkPendingOperation": {
    "zh-CN": "检查上次操作",
    en: "Check last action",
  },
  "settings.relayService.useSuggestedHost": {
    "zh-CN": "改用 {host}",
    en: "Use {host}",
  },
} as const;
