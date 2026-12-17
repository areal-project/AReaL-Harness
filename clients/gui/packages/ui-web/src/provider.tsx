import { createContext, useContext, useState, type ReactNode, type CSSProperties } from "react";
import { defaultLabels, type UiLabels } from "@areal/ui-contracts";
export type { UiLabels };
const Labels = createContext(defaultLabels);
const Container = createContext<HTMLElement | null | undefined>(undefined);
export const useUiLabels = () => useContext(Labels);
export const usePortalContainer = () => useContext(Container);
export function UiLabel({ name, sheet }: { name: "close" | "action"; sheet?: boolean }) {
  const labels = useUiLabels();
  return sheet ? labels.sheet.close : labels.dialog[name];
}
export function UiProvider({
  theme,
  labels,
  children,
  fontSize,
}: {
  theme?: "light" | "dark";
  labels?: UiLabels;
  children: ReactNode;
  fontSize?: number;
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const inherited = useUiLabels();
  const content = <Labels value={labels ?? inherited}>{children}</Labels>;
  if (!theme) return content;
  return (
    <div
      className={"aui-root " + theme}
      style={fontSize ? ({ "--ui-font-size": fontSize + "px" } as CSSProperties) : undefined}
    >
      <Container value={container}>{content}</Container>
      <div ref={setContainer} data-aui-portal="" />
    </div>
  );
}
