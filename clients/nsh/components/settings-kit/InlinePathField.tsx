import { View } from "nsh";
import { Button, Input } from "nsh-longbridge";
import { tokens } from "../../ui-kit/desktopTokens";

export interface InlinePathFieldProps {
  value: string;
  placeholder?: string;
  onChange?: (value: string) => void;
  onPickFolder?: () => void;
  browseLabel?: string;
  disabled?: boolean;
  readonly?: boolean;
  testID?: string;
}

export function InlinePathField(props: InlinePathFieldProps) {
  return (
    <View
      testID={props.testID}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: tokens.spacing.sm,
        width: "100%",
      }}
    >
      <Input
        testID={props.testID ? `${props.testID}.input` : undefined}
        size="sm"
        value={props.value}
        placeholder={props.placeholder}
        disabled={props.disabled}
        readonly={props.readonly || !props.onChange}
        accessibilityLabel={props.placeholder ?? "Folder path"}
        onChange={(e) => props.onChange?.(e.value)}
        style={{ flex: 1, minWidth: 0, ...(props.readonly || !props.onChange ? { borderWidth: 0, backgroundColor: "transparent" } : {}) }}
      />
      {() =>
        props.onPickFolder ? (
          <Button
            testID={props.testID ? `${props.testID}.browse` : undefined}
            variant="outline"
            size="sm"
            icon="folder"
            disabled={props.disabled}
            accessibilityLabel={props.browseLabel ?? "Choose Folder"}
            onPress={() => props.onPickFolder?.()}
          >
            {props.browseLabel ?? "Choose…"}
          </Button>
        ) : null
      }
    </View>
  );
}
