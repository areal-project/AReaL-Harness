import { Text, View, colorScheme, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { ResizablePanel, ResizablePanelGroup, Tree } from "nsh-longbridge";
import { Notices, notify, RowMenu } from "../ui-kit/Workbench";
import { SurfaceButton } from "../ui-kit/SurfacePrimitives";
import { surfacePalette } from "../ui-kit/desktopTokens";

function Widgets() {
  const width = signal(220);
  const chosen = signal("");
  const items = [
    {
      id: "project",
      label: "Project",
      children: Array.from({ length: 1500 }, (_, i) => ({
        id: String(i),
        label: "Conversation " + i,
      })),
    },
  ];
  return (
    <View style={{ flex: 1, backgroundColor: surfacePalette(colorScheme()).bg }}>
      <ResizablePanelGroup axis="horizontal" style={{ flex: 1 }} handleAccessibilityLabel="Resize">
        <ResizablePanel
          testID="candidate.panel"
          fixed
          preferredSize={width()}
          minSize={180}
          maxSize={420}
          onResize={(e) => width.set(e.size)}
        >
          <Tree
            testID="candidate.tree"
            accessibilityLabel="Conversations"
            items={items}
            style={{ flex: 1 }}
            defaultExpanded={["project"]}
            onAction={(e) => chosen.set(e.id)}
          />
        </ResizablePanel>
        <ResizablePanel style={{ flex: 1 }}>
          {["first", "second"].map((id) => (
            <RowMenu
              trigger={<SurfaceButton label={id} onPress={() => {}} />}
              items={[{ label: "Choose row", onSelect: () => chosen.set(id) }]}
            />
          ))}
          <SurfaceButton label="Notify" onPress={() => notify("Saved")} />
          <Text style={{ color: surfacePalette(colorScheme()).text }}>
            {"Selected " + chosen()}
          </Text>
          <Notices />
        </ResizablePanel>
      </ResizablePanelGroup>
    </View>
  );
}
mount(() => (
  <Window id="main" title="Widget evaluation" defaultSize={{ width: 1120, height: 740 }}>
    <Widgets />
  </Window>
));
