import { Text, View, colorScheme, type ViewStyle } from "nsh";
import type { JSX } from "nsh/jsx-runtime";
import { Card, CardContent } from "nsh-longbridge";
import {
  SETTINGS_CARD_RADIUS,
  SETTINGS_SECTION_TITLE_BOTTOM_GAP,
  l2CardStyle,
} from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";

export interface SettingsGroupProps {
  title: string;
  subtitle?: string;
  action?: JSX.Element;
  testID?: string;
  children: JSX.Element;
}

function settingsGroupCardStyle(scheme: "light" | "dark"): ViewStyle {
  return {
    ...l2CardStyle(scheme, { radius: SETTINGS_CARD_RADIUS }),
    overflow: "hidden",
    paddingTop: 0,
    paddingBottom: 0,
    gap: 0,
  };
}

export function SettingsGroup(props: SettingsGroupProps) {
  const palette = () => surfacePalette(colorScheme());

  return (
    <View
      testID={props.testID}
      style={{
        gap: SETTINGS_SECTION_TITLE_BOTTOM_GAP,
      }}
    >
      <View class="flex-row items-end justify-between gap-3 px-1">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text
            role="header"
            style={{
              fontSize: tokens.typography.meta,
              fontWeight: "500",
              color: palette().muted,
            }}
          >
            {props.title}
          </Text>
          {() =>
            props.subtitle ? (
              <Text
                style={{
                  fontSize: tokens.typography.meta,
                  color: palette().faint,
                  lineHeight: 17,
                }}
              >
                {props.subtitle}
              </Text>
            ) : null
          }
        </View>
        {() => (props.action ? <View class="shrink-0">{props.action}</View> : null)}
      </View>

      <Card
        testID={props.testID ? `${props.testID}.card` : undefined}
        style={settingsGroupCardStyle(colorScheme())}
      >
        <CardContent class="px-[14px] py-0">
          {props.children}
        </CardContent>
      </Card>
    </View>
  );
}
