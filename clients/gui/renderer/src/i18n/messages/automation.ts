export const automationMessages = {
  "settings.browserData.sharedShort": {
    "zh-CN": "登录数据按工作区隔离。",
    en: "Sign-ins are private to this workspace.",
  },
  "settings.browserData.title": { "zh-CN": "浏览器登录与数据", en: "Browser login and data" },
  "settings.browserData.sharedDescription": {
    "zh-CN": "登录在当前工作区内跨重启保留。清理前请关闭该工作区的浏览器页面。",
    en: "Sign-ins persist in this workspace. Close its browser pages before clearing data.",
  },
  "settings.browserData.clearCache": { "zh-CN": "清除缓存", en: "Clear cache" },
  "settings.browserData.cacheDescription": {
    "zh-CN": "清理页面与服务缓存，保留 Cookie 和登录存储。",
    en: "Remove page and service caches while keeping cookies and login storage.",
  },
  "settings.browserData.clearAll": { "zh-CN": "清除全部浏览数据", en: "Clear all browser data" },
  "settings.browserData.allDescription": {
    "zh-CN": "删除此工作区的 Cookie、登录和站点存储。",
    en: "Delete the cookies, logins and site storage in this workspace.",
  },
  "settings.browserData.confirmDescription": {
    "zh-CN": "此操作会退出内置浏览器中所有网站的登录，仅影响此工作区。",
    en: "This signs out websites in the in-app browser in this workspace.",
  },
  "settings.browserData.cancel": { "zh-CN": "取消", en: "Cancel" },
  "settings.browserData.confirmClear": {
    "zh-CN": "确认清除全部数据",
    en: "Confirm clearing all data",
  },
  "settings.browserData.cleared": { "zh-CN": "浏览数据已清理。", en: "Browser data cleared." },
} as const;
