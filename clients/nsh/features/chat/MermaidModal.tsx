import { cleanup, Overlay, signal, Text, token, View, WebView, type WebViewRef } from "nsh";
import { Button } from "nsh-longbridge";
import { statusText, tr } from "../../shared/i18n";
import { CopyFeedbackController, type ClipboardWriter, type CopyFeedbackState } from "./copy";
import { modalHtml } from "./mermaidHtml";
import { offlineWebView } from "./MermaidProvider";

export type SourceProps = { source: string; writer?: ClipboardWriter };

export function CopySource(props: SourceProps & { id: string }) {
  const feedback = signal<CopyFeedbackState | null>(null);
  const controller = new CopyFeedbackController(state => feedback.set(state));
  cleanup(() => controller.dispose());
  return (
    <Button size="xs" variant="ghost" testID={props.id}
      onPress={() => void controller.copy(props.source, props.source, props.writer)}>
      {() => {
        const state = feedback();
        return state?.key === props.source ? statusText(state.label) : tr("Copy source");
      }}
    </Button>
  );
}

export function MermaidModal(props: SourceProps & { vector: string; close: () => void }) {
  let web: WebViewRef | undefined;
  const revision = signal(0);
  return (
    <Overlay class="absolute inset-0 bg-card pt-12 px-4 pb-4 gap-2" onCancel={props.close} testID="mermaid.modal">
      <View class="flex-row items-center gap-1">
        <Text class="flex-1 text-foreground font-medium">Mermaid</Text>
        <Button size="xs" variant="ghost" accessibilityLabel={tr("Zoom out")} onPress={() => web?.postMessage("out")}>−</Button>
        <Button size="xs" variant="ghost" accessibilityLabel={tr("Zoom in")} onPress={() => web?.postMessage("in")}>+</Button>
        <Button size="xs" variant="ghost" testID="mermaid.reset" onPress={() => revision.update(n => n + 1)}>{tr("Reset zoom")}</Button>
        <CopySource id="mermaid.modal.copy" source={props.source} writer={props.writer} />
        <Button size="xs" variant="secondary" testID="mermaid.close" onPress={props.close}>{tr("Close")}</Button>
      </View>
      {() => {
        // 原生捏合比例不在 DOM 变换中；重置时同时恢复 WebKit 自身的放大状态。
        revision();
        return <WebView {...offlineWebView} zoomable class="flex-1" testID="mermaid.viewer"
          ref={node => { web = node; }} html={modalHtml(props.vector, token("card"))}
          onMessage={event => { if (event.data === "close") props.close(); }}
          onError={props.close} />;
      }}
    </Overlay>
  );
}
