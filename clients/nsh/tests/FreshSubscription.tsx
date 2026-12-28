import { mountSettingsWorkbenchProbe } from "./SettingsWorkbenchUIProbe";

// 过渡：到 0.2.0 删。复现未接管的订阅来源。
mountSettingsWorkbenchProbe("models", { subscriptionOwner: "legacy", freshSubscription: true });
