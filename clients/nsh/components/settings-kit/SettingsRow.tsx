import { Text, View, colorScheme } from "nsh";
import type { JSX } from "nsh/jsx-runtime";
import { Separator } from "nsh-longbridge";
import { hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";

export interface SettingsRowProps {
  title: string;
  description?: string;
  control?: JSX.Element;
  detail?: JSX.Element;
  divider?: boolean;
  disabled?: boolean;
  testID?: string;
}

export function SettingsRow(props: SettingsRowProps) {
  const palette = () => surfacePalette(colorScheme());

  return (
    <View testID={props.testID}>
      {() =>
        props.divider ? (
          <Separator
            style={{
              height: hairlineTokens(colorScheme()).width,
              backgroundColor: hairlineTokens(colorScheme()).resting,
            }}
          />
        ) : null
      }
      <View
        style={{
          paddingTop: tokens.spacing.md,
          paddingBottom: tokens.spacing.md,
          gap: tokens.spacing.sm,
          opacity: props.disabled ? 0.6 : 1,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: tokens.spacing.lg,
          }}
        >
          <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
            <Text
              style={{
                fontSize: tokens.typography.body,
                fontWeight: "500",
                color: palette().text,
                lineHeight: 20,
              }}
            >
              {props.title}
            </Text>
            {() =>
              props.description ? (
                <Text
                  style={{
                    fontSize: tokens.typography.meta,
                    color: palette().muted,
                    lineHeight: 17,
                  }}
                >
                  {props.description}
                </Text>
              ) : null
            }
          </View>
          {() =>
            props.control !== undefined && props.control !== null ? (
              <View
                style={{
                  flexShrink: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: tokens.spacing.sm,
                }}
              >
                {props.control}
              </View>
            ) : null
          }
        </View>
        {() =>
          props.detail !== undefined && props.detail !== null ? (
            <View style={{ width: "100%", gap: tokens.spacing.xs }}>{props.detail}</View>
          ) : null
        }
      </View>
    </View>
  );
}
