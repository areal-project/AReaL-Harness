import { cleanup, effect, signal, untracked } from "nsh";
import { BrowserWorkbench } from "../features/browser/BrowserWorkbench";
import { nativeBrowserPort } from "../features/browser/port";
import { createScopedSlotContext, type ManagedSlotContext, type SlotContext } from "../shared/slotContext";
import type { WindowFocusGuard } from "../shared/focusGuard";
import type { DomainTransport } from "../shared/domainTransport";

export function BrowserSlot(props: {
  projectId(): string | null;
  serviceGeneration(id: string | null): string | null;
  visible(): boolean;
  focusGuard: WindowFocusGuard;
  transport?: DomainTransport;
  onMount?(): void;
  onStateChange?: (summary: { tabCount: number }) => void;
  reveal(): void;
  preparePick?: Parameters<typeof BrowserWorkbench>[0]["preparePick"];
  observer?(ctx: SlotContext, handle: ManagedSlotContext): void;
}) {
  // The transport has a project/generation lease. The window owns the pool,
  // so replacing a lease never tears down a parked WebView.
  let epoch = 0;
  let managed: ManagedSlotContext | undefined;
  const context = signal<SlotContext | undefined>(undefined);
  effect(() => {
    const projectId = props.projectId();
    const serviceGeneration = props.serviceGeneration(projectId);
    const visible = props.visible();
    untracked(() => {
      if (managed?.context.isCurrent()) return;
      managed?.dispose();
      managed = undefined;
      context.set(undefined);
      if (!visible || !projectId) return;
      managed = createScopedSlotContext({
        featureId: "browser",
        slotKind: "RightPaneTab",
        slotId: "browser",
        projectId,
        serviceGeneration,
        navigationEpoch: ++epoch,
        focusGuard: props.focusGuard,
        baseTransport: props.transport,
        getCurrentNavigationEpoch: () => epoch,
        getCurrentProjectId: props.projectId,
        getCurrentServiceGeneration: props.serviceGeneration,
      });
      context.set(managed.context);
      props.observer?.(managed.context, managed);
    });
  });
  cleanup(() => managed?.dispose());
  return (
    <BrowserWorkbench
      currentProject={props.projectId}
      serviceGeneration={props.serviceGeneration}
      composing={() => props.focusGuard.isComposing()}
      reveal={props.reveal}
      preparePick={props.preparePick}
      transport={props.transport}
      context={context}
      visible={props.visible}
      port={nativeBrowserPort}
      onFocus={() => props.focusGuard.setFirstResponder("other")}
      onMount={props.onMount}
      onStateChange={props.onStateChange}
    />
  );
}
