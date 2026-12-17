import React from "react";
import {
  RiApps2Line,
  RiBarChartGroupedFill,
  RiBookOpenLine,
  RiChat3Line,
  RiCloudLine,
  RiGitBranchFill,
  RiMacbookLine,
  RiPlugLine,
  RiRocket2Fill,
  RiTimeLine,
} from "@remixicon/react";
import type { ConnectorIconKind } from "./botTypes.js";

export type BotServiceIconKind = ConnectorIconKind | "devices" | "knowledge" | "schedule";

export function normalizeConnectorIcon(raw?: string | null): ConnectorIconKind {
  switch (raw) {
    case "chat":
    case "code":
    case "deploy":
    case "eval":
    case "cloud":
    case "plug":
      return raw;
    default:
      return "plug";
  }
}

function iconToneClass(kind: BotServiceIconKind): string {
  switch (kind) {
    case "chat":
    case "code":
    case "knowledge":
      return "is-info";
    case "eval":
    case "schedule":
      return "is-success";
    case "deploy":
    case "cloud":
      return "is-warning";
    case "devices":
    case "plug":
    default:
      return "is-neutral";
  }
}

function renderServiceGlyph(kind: BotServiceIconKind, size: number) {
  switch (kind) {
    case "chat":
      return <RiChat3Line size={size} aria-hidden="true" />;
    case "code":
      return <RiGitBranchFill size={size} aria-hidden="true" />;
    case "eval":
      return <RiBarChartGroupedFill size={size} aria-hidden="true" />;
    case "deploy":
      return <RiRocket2Fill size={size} aria-hidden="true" />;
    case "cloud":
      return <RiCloudLine size={size} aria-hidden="true" />;
    case "devices":
      return <RiMacbookLine size={size} aria-hidden="true" />;
    case "knowledge":
      return <RiBookOpenLine size={size} aria-hidden="true" />;
    case "schedule":
      return <RiTimeLine size={size} aria-hidden="true" />;
    case "plug":
    default:
      return <RiPlugLine size={size} aria-hidden="true" />;
  }
}

/** 复用 Remix Icon 通用语义图标，不内置特定外部平台商标，沿用 @areal/ui-web 语义浅底板。 */
export function BotServiceIcon({ kind, size = 18 }: { kind: BotServiceIconKind; size?: number }) {
  return (
    <span className={`bot-service-icon ${iconToneClass(kind)}`} aria-hidden="true">
      {renderServiceGlyph(kind, size)}
    </span>
  );
}

/** 侧栏底部的微叠已连服务章：最多展示 3 枚已连平台图标，未连任何服务时回退为统一应用图标。 */
export function BotConnectedServicesStack({
  connectedServices,
}: {
  connectedServices: Array<{ provider: string; icon?: ConnectorIconKind }>;
}) {
  const visible = connectedServices.slice(0, 3);
  if (visible.length === 0) {
    return <RiApps2Line size={15} className="bot-sidebar-services-fallback" aria-hidden="true" />;
  }
  return (
    <span className="bot-service-micro-stack" aria-hidden="true">
      {visible.map(({ provider, icon }) => {
        const kind = normalizeConnectorIcon(icon);
        return (
          <span key={provider} className={`bot-service-micro-chip ${iconToneClass(kind)}`}>
            {renderServiceGlyph(kind, 11)}
          </span>
        );
      })}
    </span>
  );
}
