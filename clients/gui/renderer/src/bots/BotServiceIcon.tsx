import React from "react";
import {
  RiApps2Line,
  RiBarChartGroupedFill,
  RiBookOpenLine,
  RiDingdingFill,
  RiGitBranchFill,
  RiMacbookLine,
  RiRocket2Fill,
  RiTimeLine,
} from "@remixicon/react";
import type { PlatformConnectorProvider } from "./botTypes.js";

export type BotServiceIconKind =
  | "dingtalk"
  | "antcode"
  | "arena"
  | "jiuzhou"
  | "devices"
  | "knowledge"
  | "schedule";

function iconToneClass(kind: BotServiceIconKind): string {
  switch (kind) {
    case "dingtalk":
    case "antcode":
    case "knowledge":
      return "is-info";
    case "arena":
    case "schedule":
      return "is-success";
    case "jiuzhou":
      return "is-warning";
    case "devices":
    default:
      return "is-neutral";
  }
}

function renderServiceGlyph(kind: BotServiceIconKind, size: number) {
  switch (kind) {
    case "dingtalk":
      return <RiDingdingFill size={size} aria-hidden="true" />;
    case "antcode":
      return <RiGitBranchFill size={size} aria-hidden="true" />;
    case "arena":
      return <RiBarChartGroupedFill size={size} aria-hidden="true" />;
    case "jiuzhou":
      return <RiRocket2Fill size={size} aria-hidden="true" />;
    case "devices":
      return <RiMacbookLine size={size} aria-hidden="true" />;
    case "knowledge":
      return <RiBookOpenLine size={size} aria-hidden="true" />;
    case "schedule":
      return <RiTimeLine size={size} aria-hidden="true" />;
  }
}

/** 复用 Remix Icon 统一品牌与系统图标，替代手写路径并沿用 @areal/ui 语义浅底板。 */
export function BotServiceIcon({ kind, size = 18 }: { kind: BotServiceIconKind; size?: number }) {
  return (
    <span className={`bot-service-icon ${iconToneClass(kind)}`} aria-hidden="true">
      {renderServiceGlyph(kind, size)}
    </span>
  );
}

/** 侧栏底部的微叠已连服务章：最多展示 3 枚已连平台图标，未连任何服务时回退为统一应用图标。 */
export function BotConnectedServicesStack({
  connectedProviders,
}: {
  connectedProviders: PlatformConnectorProvider[];
}) {
  const visible = connectedProviders.slice(0, 3);
  if (visible.length === 0) {
    return <RiApps2Line size={15} className="bot-sidebar-services-fallback" aria-hidden="true" />;
  }
  return (
    <span className="bot-service-micro-stack" aria-hidden="true">
      {visible.map((provider) => (
        <span key={provider} className={`bot-service-micro-chip ${iconToneClass(provider)}`}>
          {renderServiceGlyph(provider, 11)}
        </span>
      ))}
    </span>
  );
}
