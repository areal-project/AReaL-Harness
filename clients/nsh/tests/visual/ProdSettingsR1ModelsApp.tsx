import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { settingsCopy } from "../../features/settings/copy";
import {
  ModelsPage,
} from "../../features/settings/pages/ModelsWorkbench";
import type { SharedSettingsPageContext } from "../../features/settings/pages/GeneralAndAppearancePages";
import { resolveNativeSettingsCapabilities } from "../../features/settings/settingsController";
import { onExternalUrlAttempt } from "../../features/surfaces/launch";
import { WINDOW_BACKDROP } from "../../ui-kit/design";
import { createSettingsWorkbenchFixture } from "./settingsWorkbenchFixtures";

/**
 * Slice 3 R1 回归探针（Models + ChatGPT OAuth）：
 * - [P1-2] 无可信 nativeDesktop 禁显 Reveal；在途 revealKey 遇到 window blur 立即作废；
 * - [P1-3] ChatGPT blocked / acceptedPending 真实分态与安全外跳次数统计（取消 0 次、确认 1 次）。
 */
const fx = createSettingsWorkbenchFixture({
  subscriptionPendingLogin: false,
  nativeDesktop: false,
});

const nativeDesktopSig = signal(false);
const subModeSig = signal<"blocked" | "unknown" | "acceptedPending">("blocked");
const externalCount = signal(0);
const lastExternalUrl = signal("");
const slowRevealPending = signal(false);

const blurListeners = new Set<() => void>();
let resolveSlowRevealFn: (() => void) | null = null;
let slowRevealArmed = false;

onExternalUrlAttempt((url) => {
  externalCount.set(externalCount() + 1);
  lastExternalUrl.set(url);
});

const baseLocalSettings = fx.host.localSettings!.bind(fx.host);
type LocalSettingsMethod = Parameters<typeof baseLocalSettings>[0];
let subLoginPending = false;
const wrappedHost = Object.assign(Object.create(fx.host), {
  async localSettings<T>(
    method: LocalSettingsMethod,
    params: Record<string, unknown>,
    connectionId: string,
  ): Promise<T> {
    if (method === "providers.revealKey" && slowRevealArmed) {
      slowRevealArmed = false;
      slowRevealPending.set(true);
      await new Promise<void>((resolve) => {
        resolveSlowRevealFn = resolve;
      });
      slowRevealPending.set(false);
      return { apiKey: "slow-revealed-secret-value" } as T;
    }
    if (method === "subscription.read") {
      return {
        sourceId: "src-s3",
        generation: "gen-s3",
        owner: "nativeV1",
        accountRevision: subLoginPending ? 11 : 10,
        transportRevision: 4,
        accountEpoch: 2,
        authenticated: false,
        state: subLoginPending ? "pending" : "signedOut",
        email: null,
        planType: null,
        activeAccountId: null,
        models: [],
        login: subLoginPending
          ? {
              loginId: "login-r1-1",
              authUrl: "https://auth.openai.com/oauth/authorize?state=r1-probe",
            }
          : null,
      } as T;
    }
    if (method === "subscription.command") {
      const action = (params.action ?? {}) as { kind?: string };
      if (action.kind === "begin") {
        if (subModeSig() !== "acceptedPending") {
          return {
            method: "subscription.command",
            requestId: String(params.requestId ?? "req-blocked"),
            state: "blocked",
            error: {
              code: "subscriptionUnavailable",
              message: subModeSig() === "unknown"
                ? "outcomeUnknown: credential write helper timed out (stage=read-header category=timeout signal=Some(9))"
                : "Subscription sign-in blocked by Host policy",
            },
          } as T;
        }
        subLoginPending = true;
        return {
          method: "subscription.command",
          requestId: String(params.requestId ?? "req-pending"),
          state: "acceptedPending",
          result: {
            sourceId: "src-s3",
            generation: "gen-s3",
            owner: "nativeV1",
            accountRevision: 11,
            transportRevision: 4,
            accountEpoch: 2,
            authenticated: false,
            state: "pending",
            models: [],
            login: {
              loginId: "login-r1-1",
              authUrl: "https://auth.openai.com/oauth/authorize?state=r1-probe",
            },
          },
        } as T;
      }
    }
    return (await baseLocalSettings(method, params, connectionId)) as T;
  },
});

const ctx: SharedSettingsPageContext = {
  host: wrappedHost,
  caps: () =>
    resolveNativeSettingsCapabilities({
      capabilities: wrappedHost.authority?.()?.capabilities,
      readOnly: false,
    }),
  copy: () => settingsCopy("en"),
  locale: () => "en",
  pendingUnknowns: () => ({}),
  isLocked: () => false,
  recordUnknown: () => {},
  reconcileControl: async () => {},
  reconcileMessage: () => null,
  sourceId: () => "src-s3",
  nativeDesktop: () => nativeDesktopSig(),
  onWindowBlur: (listener) => {
    blurListeners.add(listener);
    return () => {
      blurListeners.delete(listener);
    };
  },
  externalOpener: async () => ({ opened: true }),
};

mount(() => (
  <Window
    id="main"
    title="Slice 3 R1 Models Probe"
    backdrop={WINDOW_BACKDROP}
    defaultSize={{ width: 1180, height: 900 }}
  >
    <View style={{ flex: 1, gap: 6, padding: 8 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
        <Button
          size="xs"
          variant="outline"
          testID="probe.enableNativeDesktop"
          onPress={() => nativeDesktopSig.set(true)}
        >
          Enable Native Desktop
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.armSlowReveal"
          onPress={() => {
            slowRevealArmed = true;
          }}
        >
          Arm Slow Reveal
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.fireWindowBlur"
          onPress={() => {
            for (const fn of blurListeners) fn();
          }}
        >
          Fire Window Blur
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.resolveSlowReveal"
          onPress={() => {
            const fn = resolveSlowRevealFn;
            resolveSlowRevealFn = null;
            fn?.();
          }}
        >
          Resolve Slow Reveal
        </Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.subModeBlocked"
          onPress={() => subModeSig.set("blocked")}
        >
          Sub Blocked
        </Button>
        <Button size="xs" testID="probe.subModeUnknown" onPress={() => subModeSig.set("unknown")}>Unknown</Button>
        <Button
          size="xs"
          variant="outline"
          testID="probe.subModePending"
          onPress={() => subModeSig.set("acceptedPending")}
        >
          Sub Pending
        </Button>
        {() => (
          <Text testID="probe.externalMeta">
            {`opens=${externalCount()} url=${lastExternalUrl()} slow=${slowRevealPending()}`}
          </Text>
        )}
      </View>

      <View style={{ flex: 1 }}>
        <ModelsPage ctx={ctx} projects={() => fx.projects} />
      </View>
    </View>
  </Window>
));
