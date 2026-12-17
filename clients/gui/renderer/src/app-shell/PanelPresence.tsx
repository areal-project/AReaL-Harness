import { SidePaneFrame } from "@areal/harness-ui/compositions";
import { createContext, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";

export const PanelExiting = createContext(false);

export function PanelPresence({
  panel,
  owner,
  open,
  widthPercent,
  children,
}: {
  panel: RefObject<HTMLElement | null>;
  owner: string;
  open: boolean;
  widthPercent: number;
  children: ReactNode;
}) {
  // 只在原位置保留同一工作区最后一次打开的子树，避免重新挂载终端或浏览器。
  const [shown, setShown] = useState<{ owner: string; children: ReactNode } | null>(null);
  if (open && (shown?.children !== children || shown?.owner !== owner))
    setShown({ owner, children });
  const exiting = !open && shown?.owner === owner;
  useLayoutEffect(() => {
    if (open || !shown) return;
    const fade = exiting && panel.current?.getAnimations?.().find((a) => a.id === "panel-motion");
    if (!fade) {
      setShown(null);
      return;
    }
    let current = true;
    const release = () => {
      if (current) setShown(null);
    };
    void fade.finished.then(release, release);
    return () => {
      current = false;
    };
  }, [panel, open, exiting, shown]);
  return (
    <SidePaneFrame
      ref={panel}
      data-open={open}
      data-exiting={exiting || undefined}
      inert={!open}
      open={open || exiting}
      widthPercent={widthPercent}
    >
      <PanelExiting.Provider value={exiting}>
        {exiting ? shown.children : children}
      </PanelExiting.Provider>
    </SidePaneFrame>
  );
}
