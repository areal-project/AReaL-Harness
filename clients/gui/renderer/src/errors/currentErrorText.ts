import { createIntl } from "react-intl";
import type { Translate } from "../i18n/uiMessage.js";
import { catalogs } from "../i18n/messages.js";
import { presentError, type PresentedError } from "./errorCopy.js";

const intls = new Map<string, ReturnType<typeof createIntl>>();

function currentIntl() {
  // ApplicationIntlProvider 把当前语言写在 <html lang>；不在浏览器里时用默认语言。
  const locale =
    typeof document !== "undefined" && document.documentElement?.lang === "en" ? "en" : "zh-CN";
  let intl = intls.get(locale);
  if (!intl) {
    intl = createIntl({ locale, defaultLocale: "zh-CN", messages: catalogs[locale] });
    intls.set(locale, intl);
  }
  return intl;
}

export const currentTranslate: Translate = (id, values) =>
  currentIntl().formatMessage({ id }, values);

/** 组件外（服务、回调、没有 useI18n 的地方）按当前界面语言取错误摘要与详情。 */
export function currentPresentedError(cause: unknown): PresentedError {
  return presentError(currentTranslate, cause);
}

/** 组件外（服务、回调、没有 useI18n 的地方）按当前界面语言取错误文案。 */
export function currentErrorText(cause: unknown) {
  return currentPresentedError(cause).message;
}
