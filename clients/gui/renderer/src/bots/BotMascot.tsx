import React, { useEffect, useId, useRef, useSyncExternalStore } from "react";
import { useApplicationPreferences } from "../settings/applicationPreferences.js";
import type { AvatarShape } from "./botTypes.js";

export type BotMascotMood = "idle" | "working" | "pending" | "done" | "sleep";

function subscribeSystemReducedMotion(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
  mq.addEventListener("change", listener);
  return () => mq.removeEventListener("change", listener);
}

function getSystemReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function getServerReducedMotion(): boolean {
  return false;
}

const SHAPE_PATHS: Record<AvatarShape, string> = {
  cloud:
    "M13 38 C7 38 4 33 5 27 C3 21 7 14 14 13 C17 7 26 6 31 11 C38 11 44 17 43 24 C45 31 39 38 31 38 Z",
  blob: "M12 37 C6 34 4 25 8 18 C11 10 21 6 29 9 C38 11 44 19 42 28 C40 36 31 40 22 39 C17 39 14 38 12 37 Z",
  house:
    "M9 21 L23 8 C24.5 6.8 26.5 6.8 28 8 L40 19 C41.5 20.5 42 22.5 41.5 24.5 L39 36 C38.5 38.5 36.5 40 34 40 L14 40 C11.5 40 9.5 38.5 9 36 L7.5 25 C7.2 23.3 7.8 22 9 21 Z",
  pumpkin: "M24 10 C36 10 43 18 42 28 C41 37 33 41 24 41 C15 41 7 37 6 28 C5 18 12 10 24 10 Z",
  drop: "M22 7 C25 6 28 8 31 11 C38 17 42 24 40 32 C38 39 31 42 23 41 C14 40 8 34 9 25 C10 17 16 9 22 7 Z",
  berry:
    "M14 14 C19 8 29 8 34 13 C41 14 44 22 41 29 C41 36 34 40 27 39 C20 41 12 39 9 33 C5 27 8 17 14 14 Z",
  star: "M24 6 C28 6 31 12 36 14 C42 16 44 22 40 27 C38 31 40 37 35 40 C30 42 26 38 22 39 C16 41 10 38 9 32 C8 27 4 22 8 17 C12 12 18 6 24 6 Z",
  mint: "M24 7 C34.5 7 41.5 14.5 41.5 24 C41.5 34 33.5 40.5 24 40.5 C14.5 40.5 6.5 34 6.5 24 C6.5 14.5 13.5 7 24 7 Z",
};

function resolveShape(raw?: string): AvatarShape {
  if (raw && raw in SHAPE_PATHS) return raw as AvatarShape;
  return "cloud";
}

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/** 基于基准色派生柔和顶部高光与底部暗调，赋予陶瓷感立体层次而不引入外部色板。 */
function deriveTactileStops(hex: string): { top: string; mid: string; bottom: string } {
  const clean = hex.trim();
  const match = /^#([0-9a-fA-F]{6})$/.exec(clean);
  if (!match) {
    return { top: clean || "#FF8A47", mid: clean || "#FF6B1A", bottom: clean || "#D9520B" };
  }
  const num = Number.parseInt(match[1]!, 16);
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  const toHex = (cr: number, cg: number, cb: number) =>
    `#${[cr, cg, cb].map((v) => clampChannel(v).toString(16).padStart(2, "0")).join("")}`;
  return {
    top: toHex(r + (255 - r) * 0.28, g + (255 - g) * 0.28, b + (255 - b) * 0.28),
    mid: clean,
    bottom: toHex(r * 0.82, g * 0.82, b * 0.82),
  };
}

export function BotMascot({
  shape,
  color = "#FF6B1A",
  size = 36,
  animated = false,
  mood,
  interactive = false,
}: {
  shape?: AvatarShape | string;
  color?: string;
  size?: number;
  animated?: boolean;
  mood?: BotMascotMood;
  interactive?: boolean;
}) {
  const safeShape = resolveShape(shape);
  const effectiveMood: BotMascotMood = mood ?? (animated ? "working" : "idle");
  const rawId = useId();
  const gradId = `bot-mascot-grad-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const stops = deriveTactileStops(color);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const pupilsRef = useRef<SVGGElement | null>(null);
  const prefs = useApplicationPreferences();
  const systemReducedMotion = useSyncExternalStore(
    subscribeSystemReducedMotion,
    getSystemReducedMotion,
    getServerReducedMotion,
  );
  const prefReduced = prefs?.reducedMotion as string | boolean | undefined;
  const domReduced =
    typeof document !== "undefined" && document.documentElement?.dataset?.reducedMotion === "true";
  const reducedMotion =
    domReduced ||
    prefReduced === "on" ||
    prefReduced === true ||
    ((prefReduced === "system" || prefReduced === undefined) && systemReducedMotion);

  // 大尺寸展示场景启用轻柔光标视线跟随；响应应用内及系统减少动态效果，关闭时立刻取消待执行帧并复位瞳孔。
  useEffect(() => {
    const resetPupils = () => {
      if (pupilsRef.current) pupilsRef.current.style.transform = "";
    };
    if (!interactive || reducedMotion || typeof window === "undefined") {
      resetPupils();
      return;
    }
    if (effectiveMood === "working" || effectiveMood === "done" || effectiveMood === "sleep") {
      resetPupils();
      return;
    }

    let rafId = 0;
    const handleMove = (event: PointerEvent) => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        const host = rootRef.current;
        const pupils = pupilsRef.current;
        if (!host || !pupils) return;
        const rect = host.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const dx = Math.max(-2.1, Math.min(2.1, (event.clientX - cx) / 96));
        const dy = Math.max(-1.5, Math.min(1.5, (event.clientY - cy) / 96));
        pupils.style.transform = `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px)`;
      });
    };
    window.addEventListener("pointermove", handleMove, { passive: true });
    return () => {
      window.removeEventListener("pointermove", handleMove);
      if (rafId) window.cancelAnimationFrame(rafId);
      resetPupils();
    };
  }, [interactive, effectiveMood, reducedMotion]);

  const showCheeks = size >= 24;
  const eyeRy = effectiveMood === "working" ? 2.5 : 3.1;

  return (
    <span
      ref={rootRef}
      className={
        animated || effectiveMood !== "idle"
          ? `bot-mascot is-mood-${effectiveMood} is-animated`
          : "bot-mascot is-mood-idle"
      }
      data-mascot-mood={effectiveMood}
      aria-hidden="true"
    >
      <svg
        className="size-auto"
        width={size}
        height={size}
        viewBox="0 0 48 48"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          <radialGradient id={gradId} cx="36%" cy="22%" r="76%">
            <stop offset="0%" stopColor={stops.top} />
            <stop offset="56%" stopColor={stops.mid} />
            <stop offset="100%" stopColor={stops.bottom} />
          </radialGradient>
        </defs>

        {size >= 36 && (
          <ellipse cx="24" cy="43.5" rx="11.5" ry="2.2" fill="#000000" opacity="0.1" />
        )}

        {safeShape === "pumpkin" && (
          <path d="M18 11.2 C17 7.4 19 4.8 21.8 5.8 C22.5 7.8 21.5 10.4 20.4 12 Z" fill="#6D4C41" />
        )}

        <path d={SHAPE_PATHS[safeShape]} fill={`url(#${gradId})`} />

        <ellipse
          cx="18.5"
          cy="14.5"
          rx="6.6"
          ry="3.1"
          transform="rotate(-16 18.5 14.5)"
          fill="#FFFFFF"
          fillOpacity="0.32"
        />

        {showCheeks && (
          <>
            <ellipse cx="13.4" cy="27.2" rx="2.9" ry="1.6" fill="#FFFFFF" fillOpacity="0.28" />
            <ellipse cx="34.6" cy="27.2" rx="2.9" ry="1.6" fill="#FFFFFF" fillOpacity="0.28" />
          </>
        )}

        {effectiveMood === "done" ? (
          <>
            <path
              d="M15.8 24.5 Q18.8 20.6 21.8 24.5"
              stroke="#18181B"
              strokeWidth="2.4"
              strokeLinecap="round"
            />
            <path
              d="M26.2 24.5 Q29.2 20.6 32.2 24.5"
              stroke="#18181B"
              strokeWidth="2.4"
              strokeLinecap="round"
            />
            <path
              d="M20.8 28.6 Q24 31.8 27.2 28.6"
              stroke="#18181B"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </>
        ) : effectiveMood === "sleep" ? (
          <>
            <path
              d="M15.8 24.6 Q18.8 27.4 21.8 24.6"
              stroke="#18181B"
              strokeWidth="2.1"
              strokeLinecap="round"
              opacity="0.82"
            />
            <path
              d="M26.2 24.6 Q29.2 27.4 32.2 24.6"
              stroke="#18181B"
              strokeWidth="2.1"
              strokeLinecap="round"
              opacity="0.82"
            />
            <circle cx="24" cy="29.6" r="1.35" fill="#18181B" opacity="0.55" />
          </>
        ) : (
          <>
            <g className="bot-mascot-eyes-blink">
              <g ref={pupilsRef} className="bot-mascot-pupils">
                <ellipse cx="18.6" cy="23.6" rx="2.3" ry={eyeRy} fill="#18181B" />
                <ellipse cx="29.4" cy="23.6" rx="2.3" ry={eyeRy} fill="#18181B" />
                <circle cx="19.5" cy="22.3" r="0.9" fill="#FFFFFF" />
                <circle cx="30.3" cy="22.3" r="0.9" fill="#FFFFFF" />
                {size >= 30 && (
                  <>
                    <circle cx="17.8" cy="24.9" r="0.45" fill="#FFFFFF" fillOpacity="0.65" />
                    <circle cx="28.6" cy="24.9" r="0.45" fill="#FFFFFF" fillOpacity="0.65" />
                  </>
                )}
              </g>
            </g>
            {effectiveMood === "working" ? (
              <path d="M21.8 29.4 H26.2" stroke="#18181B" strokeWidth="1.9" strokeLinecap="round" />
            ) : effectiveMood === "pending" ? (
              <ellipse cx="24" cy="29.8" rx="2" ry="2.2" fill="#18181B" opacity="0.84" />
            ) : (
              <path
                d="M21.4 28.8 Q24 31.2 26.6 28.8"
                stroke="#18181B"
                strokeWidth="1.9"
                strokeLinecap="round"
              />
            )}
          </>
        )}
      </svg>
    </span>
  );
}

/** 主题色圆点：选中态对勾居中叠在色圆之上，避免图标与圆点横向挤压。 */
export function BotColorSwatch({
  color,
  selected = false,
  size = 18,
}: {
  color: string;
  selected?: boolean;
  size?: number;
}) {
  return (
    <svg className="size-auto" width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="8" fill={color} />
      {selected && (
        <path
          d="M6.6 10.2 L9 12.6 L13.6 7.8"
          stroke="var(--color-media-overlay-foreground)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />
      )}
    </svg>
  );
}
