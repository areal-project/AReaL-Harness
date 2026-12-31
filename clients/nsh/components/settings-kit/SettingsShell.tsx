import { tr } from "../../shared/i18n";
import { Icon } from "nsh-icon";
import { Globe } from "nsh-icon-lucide";
import { Scroll, Text, View, colorScheme } from "nsh";
import { windowState } from "nsh/desktop";
import type { JSX } from "nsh/jsx-runtime";
import { Badge, Button, Separator } from "nsh-longbridge";
import {
  EDGE_FADE,
  SETTINGS_CONTENT_MAX_WIDTH,
  SETTINGS_NAV_WIDTH,
  SETTINGS_SECTION_TOP_GAP,
  SIDEBAR_BACKDROP,
  navSelectedFill,
  sidebarSurfaceTint,
} from "../../ui-kit/design";
import { materialPalette } from "../../ui-kit/material";
import { hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { SettingsNavItem, SettingsShellHeader } from "./types";

export interface SettingsShellProps {
  navItems: readonly SettingsNavItem[];
  activeId: string;
  onSelect: (id: string) => void;
  header?: SettingsShellHeader;
  footer?: JSX.Element;
  testID?: string;
  children: JSX.Element;
}

export function SettingsShell(props: SettingsShellProps) {
  const palette = () => surfacePalette(colorScheme());
  const navPalette = () => materialPalette(colorScheme(), windowState()?.focused ?? true);
  const hairline = () => hairlineTokens(colorScheme());

  return (
    <View
      testID={props.testID ?? "settings.shell"}
      style={{
        flex: 1,
        flexDirection: "row",
        backgroundColor: palette().bg,
      }}
    >
      <View
        testID="settings.shell.nav"
        role="navigation"
        accessibilityLabel={tr("Settings sections")}
        macos={{ backdrop: SIDEBAR_BACKDROP }}
        style={{
          width: SETTINGS_NAV_WIDTH,
          flexShrink: 0,
          borderRightWidth: hairline().width,
          borderColor: hairline().resting,
          backgroundColor: sidebarSurfaceTint(colorScheme(), windowState()?.focused ?? true),
          paddingTop: tokens.spacing.md,
          paddingBottom: tokens.spacing.md,
          paddingLeft: tokens.spacing.sm,
          paddingRight: tokens.spacing.sm,
          gap: tokens.spacing.xs,
        }}
      >
        <Scroll style={{ flex: 1 }} fadingEdgeLength={EDGE_FADE}>
          <View style={{ gap: tokens.spacing.xs }}>
            {() =>
              props.navItems.map((item) => {
                const selected = item.id === props.activeId;
                return (
                  <Button
                    testID={`settings.nav.${item.id}`}
                    variant="ghost"
                    size="sm"
                    icon={item.icon === "globe" ? undefined : item.icon}
                    selected={selected}
                    disabled={item.disabled}
                    accessibilityLabel={item.label}
                    onPress={() => props.onSelect(item.id)}
                    style={{
                      justifyContent: "flex-start",
                      width: "100%",
                      borderRadius: tokens.radius.sm,
                      borderCurve: "continuous",
                      backgroundColor: selected ? navSelectedFill(colorScheme()) : "transparent",
                    }}
                  >
                    <View
                      style={{
                        flex: 1,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: tokens.spacing.xs,
                        minWidth: 0,
                      }}
                    >
                      {item.icon === "globe" ? <Icon icon={Globe} size={14} /> : null}
                      <Text
                        style={{
                          flex: 1,
                          fontSize: tokens.typography.body - 1,
                          fontWeight: selected ? "600" : "400",
                          color: selected ? navPalette().text : navPalette().mutedInk,
                          numberOfLines: 1,
                          textOverflow: "ellipsis",
                        }}
                      >
                        {item.label}
                      </Text>
                      {item.badge ? <Badge variant="secondary">{item.badge}</Badge> : null}
                    </View>
                  </Button>
                );
              })
            }
          </View>
        </Scroll>
        {() =>
          props.footer ? (
            <View style={{ gap: tokens.spacing.sm, paddingTop: tokens.spacing.sm }}>
              <Separator />
              {props.footer}
            </View>
          ) : null
        }
      </View>

      <View
        testID="settings.shell.body"
        style={{
          flex: 1,
          minWidth: 0,
          backgroundColor: palette().bg,
        }}
      >
        <Scroll style={{ flex: 1 }} fadingEdgeLength={EDGE_FADE}>
          <View
            style={{
              paddingTop: tokens.spacing.xl,
              paddingBottom: tokens.spacing.xl + tokens.spacing.lg,
              paddingLeft: tokens.spacing.xl,
              paddingRight: tokens.spacing.xl,
              alignItems: "center",
            }}
          >
            <View
              style={{
                width: "100%",
                maxWidth: SETTINGS_CONTENT_MAX_WIDTH,
                gap: tokens.spacing.xl,
              }}
            >
            {() => {
              const header = props.header;
              if (!header) return null;
              return (
                <View
                  testID="settings.shell.header"
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: tokens.spacing.md,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: tokens.spacing.xs }}>
                    <Text
                      role="header"
                      style={{
                        fontSize: tokens.typography.title + 2,
                        fontWeight: "600",
                        color: palette().text,
                      }}
                    >
                      {header.title}
                    </Text>
                    {header.subtitle ? (
                      <Text
                        style={{
                          fontSize: tokens.typography.meta + 1,
                          color: palette().muted,
                          lineHeight: 19,
                        }}
                      >
                        {header.subtitle}
                      </Text>
                    ) : null}
                  </View>
                  {header.trailing ? (
                    <View style={{ flexShrink: 0 }}>{header.trailing}</View>
                  ) : null}
                </View>
              );
            }}
            <View style={{ gap: SETTINGS_SECTION_TOP_GAP }}>{props.children}</View>
            </View>
          </View>
        </Scroll>
      </View>
    </View>
  );
}
