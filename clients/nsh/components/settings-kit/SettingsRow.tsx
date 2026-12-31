import { Text, View, colorScheme } from "nsh";
import type { JSX } from "nsh/jsx-runtime";
import { Separator } from "nsh-longbridge";
import { SETTINGS_ROW_MIN_HEIGHT } from "../../ui-kit/design";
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
          minHeight: SETTINGS_ROW_MIN_HEIGHT,
          justifyContent: "center",
          paddingTop: tokens.spacing.md,
          paddingBottom: tokens.spacing.md,
          gap: tokens.spacing.sm,
          opacity: props.disabled ? 0.6 : 1,
        }}
      >
        <View class="flex-row items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-[3px]">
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
              <View class="min-w-0 max-w-[65%] shrink flex-row items-center gap-2">
                {props.control}
              </View>
            ) : null
          }
        </View>
        {() =>
          props.detail !== undefined && props.detail !== null ? (
            <View class="w-full gap-1">{props.detail}</View>
          ) : null
        }
      </View>
    </View>
  );
}
