import noSilentCatchFallback from "./rules/no-silent-catch-fallback.ts";
import { definePlugin } from "@oxlint/plugins";
import noDisabledTest from "./rules/no-disabled-test.ts";
import requireSuppressionReason from "./rules/require-suppression-reason.ts";
import noRawResizeObserver from "./rules/no-raw-resize-observer.ts";
import noRawTimer from "./rules/no-raw-timer.ts";
import noRawDisclosure from "./rules/no-raw-disclosure.ts";
import noNativeTitle from "./rules/no-native-title.ts";
import noRendererDesktopBridge from "./rules/no-renderer-desktop-bridge.ts";
import noTransitionAll from "./rules/no-transition-all.ts";
import noRestyle from "./rules/no-restyle.ts";
import noSmokeTransportPatch from "./rules/no-smoke-transport-patch.ts";
import noSmokeExportsScrape from "./rules/no-smoke-exports-scrape.ts";
import validLayoutRole from "./rules/valid-layout-role.ts";
import noRawChromiumLaunch from "./rules/no-raw-chromium-launch.ts";
import noDirectViteSmokeServer from "./rules/no-direct-vite-smoke-server.ts";
import noAsyncWaitForFunction from "./rules/no-async-wait-for-function.ts";
import noSilentIdbTxAbort from "./rules/no-silent-idb-tx-abort.ts";
import noFunctionalErrorBoundary from "./rules/no-functional-error-boundary.ts";

import noUncheckedArrayMethod from "./rules/no-unchecked-array-method.ts";

export default definePlugin({
  meta: { name: "areal" },
  rules: {
    "no-silent-catch-fallback": noSilentCatchFallback,
    "no-unchecked-array-method": noUncheckedArrayMethod,
    "no-disabled-test": noDisabledTest,
    "require-suppression-reason": requireSuppressionReason,
    "no-raw-resize-observer": noRawResizeObserver,
    "no-raw-timer": noRawTimer,
    "no-raw-disclosure": noRawDisclosure,
    "no-native-title": noNativeTitle,
    "no-transition-all": noTransitionAll,
    "no-renderer-desktop-bridge": noRendererDesktopBridge,
    "no-restyle": noRestyle,
    "no-smoke-transport-patch": noSmokeTransportPatch,
    "no-smoke-exports-scrape": noSmokeExportsScrape,
    "valid-layout-role": validLayoutRole,
    "no-raw-chromium-launch": noRawChromiumLaunch,
    "no-direct-vite-smoke-server": noDirectViteSmokeServer,
    "no-async-wait-for-function": noAsyncWaitForFunction,
    "no-silent-idb-tx-abort": noSilentIdbTxAbort,
    "no-functional-error-boundary": noFunctionalErrorBoundary,
  },
});
