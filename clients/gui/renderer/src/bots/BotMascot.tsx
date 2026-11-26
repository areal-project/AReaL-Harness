import React from "react";
import type { AvatarShape } from "./botTypes.js";

const SHAPE_PATHS: Record<AvatarShape, string> = {
  cloud:
    "M13 38 C7 38 4 33 5 27 C3 21 7 14 14 13 C17 7 26 6 31 11 C38 11 44 17 43 24 C45 31 39 38 31 38 Z",
  blob: "M12 37 C6 34 4 25 8 18 C11 10 21 6 29 9 C38 11 44 19 42 28 C40 36 31 40 22 39 C17 39 14 38 12 37 Z",
  house:
    "M9 21 L23 8 C24.5 6.8 26.5 6.8 28 8 L40 19 C41.5 20.5 42 22.5 41.5 24.5 L39 36 C38.5 38.5 36.5 40 34 40 L14 40 C11.5 40 9.5 38.5 9 36 L7.5 25 C7.2 23.3 7.8 22 9 21 Z",
  pumpkin: "M24 11 C35 11 43 18 42 28 C41 37 33 41 24 41 C15 41 7 37 6 28 C5 18 13 11 24 11 Z",
  drop: "M22 7 C25 6 28 8 31 11 C38 17 42 24 40 32 C38 39 31 42 23 41 C14 40 8 34 9 25 C10 17 16 9 22 7 Z",
  berry:
    "M14 14 C19 8 29 8 34 13 C41 14 44 22 41 29 C41 36 34 40 27 39 C20 41 12 39 9 33 C5 27 8 17 14 14 Z",
  star: "M24 6 C28 6 31 12 36 14 C42 16 44 22 40 27 C38 31 40 37 35 40 C30 42 26 38 22 39 C16 41 10 38 9 32 C8 27 4 22 8 17 C12 12 18 6 24 6 Z",
  mint: "M24 8 C34 8 41 15 41 24 C41 34 33 40 24 40 C14 40 7 34 7 24 C7 15 14 8 24 8 Z",
};

function resolveShape(raw?: string): AvatarShape {
  if (raw && raw in SHAPE_PATHS) return raw as AvatarShape;
  return "cloud";
}

export function BotMascot({
  shape,
  color = "#FF6B1A",
  size = 36,
  animated = false,
}: {
  shape?: AvatarShape | string;
  color?: string;
  size?: number;
  animated?: boolean;
}) {
  const safeShape = resolveShape(shape);
  return (
    <span className={animated ? "bot-mascot is-animated" : "bot-mascot"} aria-hidden="true">
      <svg
        width={size}
        height={size}
        viewBox="0 0 48 48"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        {safeShape === "pumpkin" && (
          <path d="M17 12 C16 8 18 5 21 6 C22 8 21 11 20 13 Z" fill="#5C4033" />
        )}
        <path d={SHAPE_PATHS[safeShape]} fill={color} />
        <ellipse
          cx="18.5"
          cy="15.5"
          rx="5.5"
          ry="2.6"
          transform="rotate(-18 18.5 15.5)"
          fill="#FFFFFF"
          fillOpacity="0.24"
        />
        <circle cx="19" cy="24.5" r="2.2" fill="#18181B" />
        <circle cx="29" cy="24.5" r="2.2" fill="#18181B" />
        <circle cx="19.7" cy="23.8" r="0.7" fill="#FFFFFF" />
        <circle cx="29.7" cy="23.8" r="0.7" fill="#FFFFFF" />
      </svg>
    </span>
  );
}
