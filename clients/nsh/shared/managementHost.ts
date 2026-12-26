import type { SessionCapabilities } from "../features/chat/types";

// Tasks 的读写接口必须成套可用。设置按实际派发的方法判断，本地桥不依赖 WS 方法表。
export function isOlderManagementHost(caps?: SessionCapabilities, method?: string | null) {
  return caps?.hostRestartRequired === true ||
    (caps?.managementRestartRequired === true && method !== null &&
      (method === undefined || !caps.writeMethods?.includes(method)));
}
