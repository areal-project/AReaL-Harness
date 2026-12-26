import { Text, View, colorScheme } from "nsh";
import type { JSX } from "nsh/jsx-runtime";
import { Card, CardContent } from "nsh-longbridge";
import { elevationLadder, hairlineTokens, surfacePalette, surfaceShadows, tokens } from "../../ui-kit/desktopTokens";

export interface SettingsGroupProps {
  title: string;
  subtitle?: string;
  action?: JSX.Element;
  testID?: string;
  children: JSX.Element;
}

export function SettingsGroup(props: SettingsGroupProps) {
  const palette = () => surfacePalette(colorScheme());

  return (
    <View
      testID={props.testID}
      style={{
        gap: tokens.spacing.sm,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-end",
          justifyContent: "space-between",
          gap: tokens.spacing.md,
          paddingLeft: tokens.spacing.xs,
          paddingRight: tokens.spacing.xs,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            role="header"
            style={{
              fontSize: tokens.typography.body - 0.5,
              fontWeight: "600",
              color: palette().text,
            }}
          >
            {props.title}
          </Text>
          {() =>
            props.subtitle ? (
              <Text
                style={{
                  fontSize: tokens.typography.meta,
                  color: palette().muted,
                  lineHeight: 17,
                }}
              >
                {props.subtitle}
              </Text>
            ) : null
          }
        </View>
        {() => (props.action ? <View style={{ flexShrink: 0 }}>{props.action}</View> : null)}
      </View>

      <Card
        style={{
          backgroundColor: elevationLadder(colorScheme()).L2,
          borderColor: hairlineTokens(colorScheme()).resting,
          borderWidth: hairlineTokens(colorScheme()).width,
          borderRadius: tokens.radius.md,
          borderCurve: "continuous",
          boxShadow: [...surfaceShadows(colorScheme()).card],
          paddingTop: 0,
          paddingBottom: 0,
          gap: 0,
        }}
      >
        <CardContent
          style={{
            paddingLeft: tokens.spacing.lg,
            paddingRight: tokens.spacing.lg,
            paddingTop: 0,
            paddingBottom: 0,
          }}
        >
          {props.children}
        </CardContent>
      </Card>
    </View>
  );
}
