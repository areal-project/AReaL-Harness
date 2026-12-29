import { colorScheme, computed, effect, Image, linkedSignal, signal, Text, View } from "nsh";
import { TextView } from "nsh/base";
import { Button } from "nsh-longbridge";
import { tr } from "../../shared/i18n";
import { markdownViewStyles } from "../../ui-kit/design";
import { CopySource, MermaidModal, type SourceProps } from "./MermaidModal";
import { MermaidContext } from "./MermaidProvider";
import type { Raster } from "./mermaidPool";

export function MermaidBlock(props: SourceProps & { streaming: boolean }) {
  const pool = MermaidContext();
  const code = signal(false);
  const settled = computed(() => props.streaming ? undefined : props.source);
  const expanded = linkedSignal(() => { settled(); return false; });
  const image = linkedSignal<Raster | null | undefined>(() => { settled(); return undefined; });
  const close = () => expanded.set(false);
  const showCode = () => code() || image() === null;
  effect(() => {
    const source = settled();
    if (source === undefined) return;
    const theme = colorScheme();
    let cancelled = false;
    let cancel: (() => void) | undefined;
    // 缓存命中会同步回调。等本轮布局结束再更新图像，已回收的行不再进入队列。
    queueMicrotask(() => {
      if (cancelled) return;
      if (!pool) return image.set(null);
      cancel = pool.request({ source, theme, scale: 2 }, result => {
        image.set(result);
        if (!result) close();
      });
    });
    return () => { cancelled = true; cancel?.(); };
  });
  return (
    <View class="w-full rounded-md bg-card border border-border overflow-hidden">
      <View class="flex-row items-center gap-1 px-2 py-1">
        <Button size="xs" variant="ghost" selected={!showCode()} testID="mermaid.diagram"
          disabled={image() === null} onPress={() => code.set(false)}>{tr("Diagram")}</Button>
        <Button size="xs" variant="ghost" selected={showCode()} testID="mermaid.code"
          onPress={() => code.set(true)}>{tr("Code")}</Button>
        <View class="flex-1" />
        <CopySource id="mermaid.copy" source={props.source} writer={props.writer} />
        <Button size="xs" variant="ghost" testID="mermaid.expand" disabled={!image()} hasPopup expanded={expanded()}
          onPress={() => expanded.set(true)}>{tr("Expand")}</Button>
      </View>
      {() => {
        const current = image();
        if (showCode()) return (
          <View class="w-full px-2 pb-2 gap-1">
            {current === null ? <Text class="text-xs text-muted-foreground" testID="mermaid.error">
              {tr("Couldn’t render this diagram. Showing the source.")}
            </Text> : null}
            <TextView selectable testID="mermaid.source" class="w-full" codeBlockLanguageLabel={false}
              styles={markdownViewStyles(colorScheme())}
              document={{ blocks: [{ type: "codeBlock", code: props.source, language: "mermaid", wrap: true }] }} />
          </View>
        );
        return (
          <View class="w-full h-56 items-center justify-center p-3" testID="mermaid.preview"
            onPress={() => { if (current) expanded.set(true); }}>
            {current ? <Image testID="mermaid.image" class="w-full h-full object-contain"
              accessibilityLabel={tr("Diagram")} src={current.png} fadeDuration={0}
              onError={() => { if (image() === current) image.set(null); }} />
              : <Text class="text-sm text-muted-foreground">{tr("Rendering diagram…")}</Text>}
          </View>
        );
      }}
      {() => expanded() && image() ? <MermaidModal vector={image()!.vector} source={props.source}
        writer={props.writer} close={close} /> : null}
    </View>
  );
}
