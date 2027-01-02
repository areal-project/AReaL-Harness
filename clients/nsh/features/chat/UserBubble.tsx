import { Icon } from "nsh-icon";
import { Users } from "nsh-icon-lucide";
import { Image, Text, View, colorScheme } from "nsh";
import { Button } from "nsh/base";
import { computeImageDisplaySize, type LocalImage } from "../../../client-ts/src/composer-session/index.ts";
import { hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { withHexAlpha } from "../../ui-kit/material";
import { tr } from "../../shared/i18n";

// Reserve identical padding and spacing while ownership moves from draft to live transcript.
export function userBubbleStyle(scheme: "light" | "dark", matched = false) {
  const palette = surfacePalette(scheme);
  const line = hairlineTokens(scheme);
  const fill = scheme === "dark" ? withHexAlpha(palette.text, "24") : palette.surfaceElevated;
  const border = scheme === "dark" ? palette.userBorder : line.resting;
  return {
    maxWidth: "76%",
    borderRadius: 18,
    borderCurve: tokens.cornerCurve,
    paddingLeft: 14,
    paddingRight: 14,
    paddingTop: 10,
    paddingBottom: 10,
    backgroundColor: matched ? palette.accent : fill,
    borderWidth: line.width,
    borderColor: matched ? palette.accent : border,
    gap: tokens.spacing.sm,
  } as const;
}

export function SwarmBadge(props: { itemId?: string }) {
  return (
    <View testID={props.itemId ? `chat.swarmBadge.${props.itemId}` : undefined}
      class="self-start flex-row items-center gap-1 rounded-full bg-background px-2 py-0.5">
      <Icon icon={Users} size={12} class="text-muted-foreground" />
      <Text class="text-xs font-medium text-foreground">Swarm</Text>
    </View>
  );
}

export function InlineImage(props: {
  image: Partial<LocalImage>;
  testID?: string;
  open?: (src: string) => void;
  failed?: (message: string) => void;
}) {
  const { size, src } = props.image;
  const box = computeImageDisplaySize(size?.width ?? 0, size?.height ?? 0, 320, 224);
  return (
    <View style={{ ...box, maxWidth: "100%", alignSelf: "flex-start", borderRadius: tokens.radius.md,
      borderCurve: tokens.cornerCurve, overflow: "hidden", backgroundColor: surfacePalette(colorScheme()).surface }}>
      {src ? (
        <Button testID={props.testID} accessibilityLabel={tr("Preview")} class="size-full"
          onPress={() => props.open?.(src)}>
          <Image src={src} class="size-full object-contain" fadeDuration={0}
            onError={e => props.failed?.(e.message || tr("Image decode failed"))} />
        </Button>
      ) : null}
    </View>
  );
}
