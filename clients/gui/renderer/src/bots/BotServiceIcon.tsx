import React from "react";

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

/**
 * 定制矢量品牌图标，复用 AReaL GUI 语义浅底色（无魔法色值与强渐变），兼顾服务辨识度与安静工作台气质。
 */
export function BotServiceIcon({ kind, size = 20 }: { kind: BotServiceIconKind; size?: number }) {
  return (
    <span className={`bot-service-icon ${iconToneClass(kind)}`} aria-hidden="true">
      <svg
        width={size}
        height={size}
        viewBox="0 0 40 40"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        {kind === "dingtalk" && (
          <path
            d="M10.8 10.8 C15.8 12.8 22.8 14.2 29.4 14.4 C27.2 17.4 24.0 19.5 20.0 20.5 L24.8 20.8 C21.2 24.4 17.6 27.4 13.8 30.2 L16.2 23.8 L12.0 23.4 C12.9 21.0 14.0 19.0 15.5 17.4 C12.6 16.3 10.8 14.0 10.8 10.8 Z"
            fill="currentColor"
          />
        )}
        {kind === "antcode" && (
          <g stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14.5 15.2 V24.8" />
            <path d="M25.5 17.2 C25.5 22.2 14.5 20.4 14.5 24.8" />
            <circle cx="14.5" cy="12.6" r="2.5" />
            <circle cx="14.5" cy="27.4" r="2.5" />
            <circle cx="25.5" cy="14.6" r="2.5" />
          </g>
        )}
        {kind === "arena" && (
          <g fill="currentColor">
            <rect x="10.5" y="20.5" width="4.4" height="8.5" rx="2.2" />
            <rect x="17.8" y="13.0" width="4.4" height="16.0" rx="2.2" />
            <rect x="25.1" y="17.0" width="4.4" height="12.0" rx="2.2" />
            <path d="M20 7.6 L21.6 9.5 L20 11.4 L18.4 9.5 Z" />
          </g>
        )}
        {kind === "jiuzhou" && (
          <g fill="currentColor">
            <path d="M20 8.8 C22.8 11.6 24.2 15.4 24.2 20.2 L24.2 22.4 L15.8 22.4 L15.8 20.2 C15.8 15.4 17.2 11.6 20 8.8 Z" />
            <path d="M15.8 18.0 L11.6 21.8 L11.6 24.6 L15.8 22.4 Z" opacity="0.85" />
            <path d="M24.2 18.0 L28.4 21.8 L28.4 24.6 L24.2 22.4 Z" opacity="0.85" />
            <rect x="18.1" y="24.4" width="3.8" height="4.4" rx="1.9" opacity="0.72" />
          </g>
        )}
        {kind === "devices" && (
          <g>
            <rect
              x="11"
              y="11.8"
              width="18"
              height="12.2"
              rx="2.4"
              stroke="currentColor"
              strokeWidth="2.2"
              fill="currentColor"
              fillOpacity="0.14"
            />
            <rect x="8.4" y="26.2" width="23.2" height="2.4" rx="1.2" fill="currentColor" />
          </g>
        )}
        {kind === "knowledge" && (
          <g stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M11 12.5 H16.5 A3.5 3.5 0 0 1 20 16 V27.5 A2.8 2.8 0 0 0 17.2 25 H11 Z" />
            <path d="M29 12.5 H23.5 A3.5 3.5 0 0 0 20 16 V27.5 A2.8 2.8 0 0 1 22.8 25 H29 Z" />
          </g>
        )}
        {kind === "schedule" && (
          <g stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="20" cy="20" r="9.2" />
            <path d="M20 14.8 V20 L23.8 22.2" />
          </g>
        )}
      </svg>
    </span>
  );
}
