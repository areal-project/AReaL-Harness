import { View } from "nsh";
import type { JSX } from "nsh/jsx-runtime";
import {
  ScrollArea,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "nsh-longbridge";
import { useLayerEntry } from "../../ui-kit/layerStack";
import { tokens } from "../../ui-kit/desktopTokens";

export interface TaskDetailSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  subtitle?: string;
  footer?: JSX.Element;
  testID?: string;
  children: JSX.Element;
}

export function TaskDetailSheet(props: TaskDetailSheetProps) {
  useLayerEntry({
    id: props.testID ?? "task.detail.sheet",
    kind: "sheet",
    open: () => props.open,
    onDismiss: () => props.onOpenChange(false),
  });

  return (
    <Sheet
      open={props.open}
      onOpenChange={(e) => props.onOpenChange(e.open)}
      accessibilityLabel={props.title}
    >
      <SheetContent
        testID={props.testID ?? "task.detail.sheet"}
        side="right"
        style={{ width: 460, maxWidth: "90%" }}
      >
        <SheetHeader>
          <SheetTitle>{props.title}</SheetTitle>
          {() => (props.subtitle ? <SheetDescription>{props.subtitle}</SheetDescription> : null)}
        </SheetHeader>
        <ScrollArea style={{ flex: 1 }}>
          <View
            style={{
              paddingLeft: tokens.spacing.lg,
              paddingRight: tokens.spacing.lg,
              paddingBottom: tokens.spacing.lg,
              gap: tokens.spacing.md,
            }}
          >
            {props.children}
          </View>
        </ScrollArea>
        {() => (props.footer ? <SheetFooter>{props.footer}</SheetFooter> : null)}
      </SheetContent>
    </Sheet>
  );
}
