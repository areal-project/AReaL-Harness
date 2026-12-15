// Playwright 启动 Chromium 时已自带此开关，Electron 和直接 spawn 的测试需要自行传入。
// 真实 safeStorage 验收和正常桌面启动不得使用此助手。
export function testBrowserArgs(args: readonly string[], platform = process.platform) {
  if (platform !== "darwin") return args;
  const flag = "--use-mock-keychain";
  return [flag, ...args.filter((arg) => arg !== flag)];
}
