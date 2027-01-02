import { Text, View, colorScheme, type Signal } from "nsh";
import { Input } from "nsh/base";
import { Icon } from "nsh-icon";
import { WifiOff } from "nsh-icon-lucide";
import {
  Accordion, AccordionItem, AccordionPanel, AccordionTrigger, Button,
  Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle,
} from "nsh-longbridge";
import type { Group, Target } from "../features/sidebar/index";
import { statusText, tr } from "../shared/i18n";
import { BREAKPOINTS, iconClassFor } from "../ui-kit/design";
import { surfacePalette, tokens } from "../ui-kit/desktopTokens";

type WorkspaceProps = {
  connectionPhase: () => "connecting" | "connected" | "offline";
  groups: () => Group[];
  newConversation: () => void;
};

export function renderEmptyWorkspace(props: WorkspaceProps & {
  rawError: () => string;
  detailsOpen: Signal<string[]>;
  reconnect: () => void;
  busy: () => string;
  canAddProject: () => boolean;
  addProject: () => void;
  isProjectlessEmpty: () => boolean;
  projectlessComposer: () => ReturnType<typeof View>;
}) {
  const { connectionPhase, groups, newConversation, rawError, detailsOpen,
    reconnect, busy, canAddProject, addProject, isProjectlessEmpty } = props;
  const phase = connectionPhase();
  const scheme = colorScheme();
  const palette = surfacePalette(scheme);
  if (phase === "offline") {
    return (
      <View
        testID="workspace.offline"
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: tokens.spacing.xl,
        }}
      >
        <View style={{ width: "100%", maxWidth: 420, gap: tokens.spacing.md }}>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Icon icon={WifiOff} size={20} class={iconClassFor(scheme, "muted")} />
              </EmptyMedia>
              <EmptyTitle>{tr("AReaL background service is offline")}</EmptyTitle>
              <EmptyDescription>
                {tr("Unable to reach the local AReaL service right now. Your conversations and unsent drafts are safely preserved on disk. Reconnect to resume.")}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <View style={{ flexDirection: "row", justifyContent: "center" }}>
                <Button
                  variant="default"
                  size="md"
                  testID="connection.reconnect"
                  onPress={reconnect}
                >
                  {tr("Reconnect")}</Button>
              </View>
            </EmptyContent>
          </Empty>
          {rawError() ? (
            <View style={{ width: "100%", maxWidth: 340, alignSelf: "center" }}>
              <Accordion
                value={detailsOpen()}
                onChange={(e) => detailsOpen.set(e.value)}
              >
                <AccordionItem value="details">
                  <AccordionTrigger
                    testID="connection.details.toggle"
                    labelStyle={{ fontSize: tokens.typography.meta, color: palette.muted }}
                  >
                    {tr("Technical details")}</AccordionTrigger>
                  <AccordionPanel>
                    <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                      {statusText(rawError())}
                    </Text>
                  </AccordionPanel>
                </AccordionItem>
              </Accordion>
            </View>
          ) : null}
        </View>
      </View>
    );
  }
  const primaryProject = groups()[0]?.name;
  const hasAnyProject = groups().length > 0;
  if (isProjectlessEmpty()) {
    return props.projectlessComposer();
  }
  return (
    <View
      testID="workspace.empty"
      style={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        padding: tokens.spacing.xl,
      }}
    >
      <View style={{ width: "100%", maxWidth: 420 }}>
        <Empty>
          <EmptyHeader>
            <Text style={{ fontSize: 26, fontWeight: "500", color: palette.text, textAlign: "center" }}>
              {primaryProject ? tr("What should we build in {0}?", primaryProject) : tr("What would you like to build?")}
            </Text>
          </EmptyHeader>
          <EmptyContent>
            <View style={{ flexDirection: "row", justifyContent: "center", gap: tokens.spacing.sm }}>
              {hasAnyProject ? (
                <Button
                  variant="default"
                  size="md"
                  testID="empty.newConversation"
                  disabled={!!busy()}
                  onPress={newConversation}
                >
                  {tr("New conversation")}
                </Button>
              ) : (
                <Button
                  variant="default"
                  size="md"
                  testID="empty.addProject"
                  disabled={!canAddProject() || !!busy()}
                  onPress={() => void addProject()}
                >
                  {tr("Open project")}
                </Button>
              )}
            </View>
          </EmptyContent>
        </Empty>
      </View>
    </View>
  );
}

// The persisted chat must precede the startup editor for reverse accessibility traversal.
// Demo mode deliberately has no extra native layout wrapper.
export function ChatSlots(props: WorkspaceProps & {
  demo: boolean;
  renderChatSlot: () => ReturnType<typeof View> | null;
  startupVisible: () => boolean;
  draftTarget: () => { name: string } | null;
  active: () => Target | null;
  startupText: Signal<string>;
  startupComposing: () => boolean;
  setStartupComposing: (composing: boolean) => void;
  startupEditing: Signal<boolean>;
}) {
  const { renderChatSlot, startupVisible, draftTarget, startupText, startupComposing,
    setStartupComposing, startupEditing, connectionPhase, groups, active, newConversation } = props;
  if (props.demo) return <>{() => renderChatSlot()}</>;
  return (
    <>
      <View
        style={
          startupVisible() && !draftTarget()
            ? { height: 0, overflow: "hidden" }
            : { flex: 1 }
        }
      >
        {() => renderChatSlot()}
      </View>
      <View
        style={
          startupVisible() && !draftTarget()
            ? { flex: 1 }
            : { height: 0, overflow: "hidden" }
        }
      >
        {() =>
          startupVisible() && !draftTarget() ? (
            <View testID="workspace.connecting" style={{ flex: 1, justifyContent: "flex-end", alignItems: "center", padding: 20 }}>
              <View style={{
                width: "100%", maxWidth: BREAKPOINTS.chatTrackWidth, padding: 12,
                borderWidth: 1, borderRadius: 20, borderColor: surfacePalette(colorScheme()).border,
                backgroundColor: surfacePalette(colorScheme()).surface,
              }}>
                <Input testID="workspace.startupDraft" role="textbox" multiline submitBehavior="newline"
                  accessibilityLabel={tr("New conversation")} placeholder={tr("Ask anything...")}
                  value={startupText()}
                  onCompositionChange={e => setStartupComposing(e.composing)}
                  onChange={e => {
                    startupText.set(e.value);
                    startupEditing.set(e.value.length > 0 || startupComposing());
                  }}
                  style={{ minHeight: 40, fontSize: tokens.typography.body, color: surfacePalette(colorScheme()).text }} />
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text style={{ flex: 1, fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).muted }}>
                    {() => connectionPhase() === "connecting" ? tr("Connecting to AReaL…") :
                      groups().find(g => g.project.projectId === active()?.projectId)?.name ?? groups()[0]?.name ?? ""}
                  </Text>
                  {() => connectionPhase() === "connected" ? (
                    <Button variant="ghost" size="sm" disabled={startupComposing()} onPress={() => {
                      startupText.set("");
                      startupEditing.set(false);
                    }}>{tr("Discard")}</Button>
                  ) : null}
                  <Button testID="workspace.startDraft" size="sm"
                    disabled={connectionPhase() !== "connected" || startupComposing() || !groups().length}
                    onPress={newConversation}>{tr("New conversation")}</Button>
                </View>
              </View>
            </View>
          ) : null
        }
      </View>
    </>
  );
}
