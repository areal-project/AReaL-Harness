import { Image, Overlay, Scroll, Text, View, signal } from "nsh";
import { Icon } from "nsh-icon";
import { ExternalLink, Minus, Plus, RotateCcw, X } from "nsh-icon-lucide";
import { Button } from "nsh-longbridge";
import { tr } from "../../shared/i18n";
import { useLayerEntry } from "../../ui-kit/layerStack";

export type LightboxImage = {
  src: string;
  title: string;
  meta?: string;
  workspacePath?: string;
};

const ZOOM_STEPS = [50, 75, 100, 125, 150, 200, 300] as const;
const DEFAULT_ZOOM_INDEX = 2;

const ZOOM_WIDTH_CLASS: Record<(typeof ZOOM_STEPS)[number], string> = {
  50: "w-[50%] h-[50%]",
  75: "w-[75%] h-[75%]",
  100: "w-full h-full",
  125: "w-[125%] h-[125%]",
  150: "w-[150%] h-[150%]",
  200: "w-[200%] h-[200%]",
  300: "w-[300%] h-[300%]",
};

export type StreamImageModalProps = {
  image: LightboxImage;
  close: () => void;
  onOpenInFiles?: (path: string) => void;
};

/**
 * 全屏图片缩放灯箱：
 * - 经 `useLayerEntry` 接入全局无头 `layerStack`，支持 `Esc` 与按钮退场；
 * - 全程使用语义 Tailwind 类，不引入内联 `style`。
 */
export function StreamImageModal(props: StreamImageModalProps) {
  const zoomIndex = signal(DEFAULT_ZOOM_INDEX);
  const zoomPercent = () => ZOOM_STEPS[zoomIndex()];

  const zoomIn = () => zoomIndex.set(Math.min(ZOOM_STEPS.length - 1, zoomIndex() + 1));
  const zoomOut = () => zoomIndex.set(Math.max(0, zoomIndex() - 1));
  const resetZoom = () => zoomIndex.set(DEFAULT_ZOOM_INDEX);

  useLayerEntry({
    id: "stream.image.modal",
    kind: "dialog",
    open: () => true,
    onDismiss: () => props.close(),
  });

  return (
    <Overlay
      class="absolute inset-0 bg-card/95 pt-10 px-4 pb-4 gap-3"
      onCancel={props.close}
      testID="stream.image.modal"
    >
      <View class="flex-row items-center gap-2 border-b border-border pb-2">
        <View class="flex-1 gap-0.5 min-w-0">
          <Text class="text-sm font-semibold text-foreground truncate">
            {props.image.title}
          </Text>
          {props.image.meta ? (
            <Text class="text-xs text-muted-foreground truncate">
              {props.image.meta}
            </Text>
          ) : null}
        </View>
        <View class="flex-row items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            iconOnly
            testID="stream.image.zoomOut"
            accessibilityLabel={tr("Zoom out")}
            disabled={zoomIndex() === 0}
            onPress={zoomOut}
          >
            <Icon icon={Minus} size={14} class="text-foreground" />
          </Button>
          <Text
            testID="stream.image.zoomLevel"
            class="text-xs text-muted-foreground min-w-10 text-center"
          >
            {`${zoomPercent()}%`}
          </Text>
          <Button
            size="xs"
            variant="ghost"
            iconOnly
            testID="stream.image.zoomIn"
            accessibilityLabel={tr("Zoom in")}
            disabled={zoomIndex() === ZOOM_STEPS.length - 1}
            onPress={zoomIn}
          >
            <Icon icon={Plus} size={14} class="text-foreground" />
          </Button>
          <Button
            size="xs"
            variant="ghost"
            testID="stream.image.reset"
            accessibilityLabel={tr("Reset zoom")}
            onPress={resetZoom}
          >
            <Icon icon={RotateCcw} size={12} class="text-muted-foreground" />
            {tr("Reset zoom")}
          </Button>
          {props.image.workspacePath && props.onOpenInFiles ? (
            <Button
              size="xs"
              variant="outline"
              testID="stream.image.openInFiles"
              onPress={() => {
                const target = props.image.workspacePath!;
                props.close();
                props.onOpenInFiles?.(target);
              }}
            >
              <Icon icon={ExternalLink} size={12} class="text-foreground" />
              {tr("Open in Files")}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="secondary"
            testID="stream.image.close"
            accessibilityLabel={tr("Close")}
            onPress={props.close}
          >
            <Icon icon={X} size={13} class="text-foreground" />
            {tr("Close")}
          </Button>
        </View>
      </View>

      <Scroll
        class="flex-1 rounded-md border border-border bg-background"
        onKeyDown={(e) => {
          if (e.key === "Escape") props.close();
          else if (e.key === "+" || e.key === "=") zoomIn();
          else if (e.key === "-") zoomOut();
          else if (e.key === "0") resetZoom();
        }}
      >
        <View class="flex-1 min-h-full items-center justify-center p-4">
          {() => (
            <Image
              testID="stream.image.viewer"
              accessibilityLabel={props.image.title}
              src={props.image.src}
              class={`${ZOOM_WIDTH_CLASS[zoomPercent()]} object-contain`}
              fadeDuration={0}
            />
          )}
        </View>
      </Scroll>
    </Overlay>
  );
}
