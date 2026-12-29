import { Image, Scroll, signal, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import { Button } from "nsh-longbridge";
import { tr } from "../../shared/i18n";
import { useLayerEntry } from "../../ui-kit/layerStack";

export function ImageLightboxModal(props: { src: string; label: string; onClose: () => void }) {
  const scale = signal(1);
  const height = signal(0);
  useLayerEntry({ kind: "dialog", open: () => true, onDismiss: props.onClose });
  return (
    <Dialog testID="image.lightbox" accessibilityLabel={props.label} animation="fade"
      class="w-[96%] h-[94%] rounded-lg bg-background overflow-hidden"
      backdropClass="bg-foreground/40" backdropTestID="image.backdrop"
      closeOnEscape closeOnBackdropPress onOpenChange={({ open }) => { if (!open) props.onClose(); }}>
      <View class="flex-row items-center gap-2 px-4 py-2 border-b border-border">
        <Text class="flex-1 truncate text-foreground">{props.label}</Text>
        <Button size="sm" variant="ghost" testID="image.out" accessibilityLabel={tr("Zoom out")}
          disabled={scale() <= 1} onPress={() => scale.set(Math.max(1, scale() / 1.5))}>−</Button>
        <Button size="sm" variant="ghost" testID="image.reset" accessibilityLabel={tr("Reset zoom")}
          onPress={() => scale.set(1)}>{() => Math.round(scale() * 100) + "%"}</Button>
        <Button size="sm" variant="ghost" testID="image.in" accessibilityLabel={tr("Zoom in")}
          disabled={scale() >= 8} onPress={() => scale.set(Math.min(8, scale() * 1.5))}>+</Button>
        <Button size="sm" variant="outline" testID="image.close" onPress={props.onClose}>{tr("Close")}</Button>
      </View>
      <Scroll class="flex-1" minimumZoomScale={1} maximumZoomScale={8} zoomScale={scale()} centerContent
        onLayout={({ bounds }) => height.set(bounds.size.height)}
        onScroll={event => scale.set(event.zoomScale)}>
        <View style={{ height: height() }}>
          <Image src={props.src} accessibilityLabel={props.label} class="size-full object-contain" />
        </View>
      </Scroll>
    </Dialog>
  );
}
