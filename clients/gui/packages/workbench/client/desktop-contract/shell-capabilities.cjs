// @ts-check
"use strict";
// 桌面壳能力清单：preload 暴露给界面的每个成员、主进程自己处理的每条命令，都在这里归类。
// shell：只有桌面能做、网页不需要等价物的系统能力（截图、窗口、系统对话框、自动更新、通知）。
// transitional：业务读写暂时走 IPC，网页那边已走 Host；目标是迁到 Host 后从这里删掉。
// shell-capabilities.test.cjs 把清单和 preload.cjs、transport.cjs 绑在一起，transitional 只减不增。

/** @typedef {{kind:'shell'|'transitional', reason:string}} Capability */

/** @type {Record<string, Capability>} */
const bridge = {};
/** @param {'shell'|'transitional'} kind @param {string} reason @param {string} names */
const add = (kind, reason, names) => {
  for (const name of names.trim().split(/\s+/)) bridge[name] = { kind, reason };
};

add(
  "shell",
  "系统截图与录屏权限",
  `getSnapShotState requestSnapShotPermissions setupSnapShot captureSnapShot checkSnapShotShortcut
   setSnapShotShortcutSuppressed listPendingSnapShots readSnapShot setSnapShotAnimationDestination
   dismissSnapShotAnimation acknowledgeSnapShot onSnapShotEvent`,
);
add("shell", "拖入文件的本机路径", "droppedFilePath");
add("shell", "向 Host 换取本机票据", "getHostTicket");
add("shell", "原生菜单与对话框语言", "setInterfaceLocale");
add("shell", "窗口首帧显示", "presentReady");
add("shell", "安装命令行工具到系统路径", "installCommandLineTools");
add("shell", "退出流程与进度", "onQuitProgress onQuitRequested");
add("shell", "原生窗口关闭确认与重新显示", "onWindowClosing onWindowOpened");
add("shell", "桌面自动更新", "updateState downloadUpdate recoverUpdateResources onUpdate");
add("shell", "内嵌预览窗口", "preview onPreviewEvent");
add(
  "shell",
  "系统目录选择框",
  "chooseProjectDirectory chooseTaskDirectory chooseProjectlessDirectory",
);
add("shell", "用系统应用打开文件", "fileOpen");
add("shell", "用系统浏览器打开授权页等外部链接", "openExternal");
add("shell", "窗口外观主题", "theme onTheme");
add("shell", "系统通知点击", "onNotificationOpen");

add("transitional", "业务命令；网页走 Host desktop.command 与 session.*", "command");
add("shell", "读取和订阅窗口、菜单栏与资源恢复状态", "nativeState onNativeState");
add("shell", "重试应用桌面代理与 CA 证书网络策略", "retryNetworkPolicy");
add("shell", "将渲染进程结构化脱敏故障写入本机诊断环", "reportRendererDiagnostic");
add("transitional", "旧版快照探针；业务从 Host 读模型获取", "snapshot");
add("shell", "保存本机问题报告与截图", "bugReport");
add("shell", "管理内嵌浏览器的本机数据", "browserData");
add("shell", "系统保存诊断文件", "exportDiagnostics");
add("shell", "显式读取本机供应商密钥", "revealProviderKey");
add("shell", "选择插件包并消费本机选择票据", "pluginArchive");

add("shell", "原窗口的终端租约与进程控制", "terminalProcess");
add("shell", "本机后台启停、交接恢复与应用退出", "hostLifecycle");
add("shell", "安装或卸载本机 Host", "hostInstallation");
add("shell", "升级本机 Host", "hostUpdate");

const mainCommands = {};
const desktopOperations = {};

/** 业务仍走 IPC 的上限：迁走一项就把对应数字减一，不允许加回去。 */
const transitionalLimit = { bridge: 2, mainCommands: 0 };

module.exports = { bridge, mainCommands, desktopOperations, transitionalLimit };
