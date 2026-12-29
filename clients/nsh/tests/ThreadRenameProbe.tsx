import { Window } from "nsh/desktop";
import { mount, Text, View, signal } from "nsh";
import { Sidebar } from "../features/sidebar/Sidebar";
import { projectIndex } from "../features/sidebar";

export default function ThreadRenameProbe() {
  const result = signal("");
  const groups = projectIndex([{ projectId: "p", alias: { sourceId: "src", projectId: "owner" }, summaries: { items: [
    { id: "t", name: "Before" },
    { id: "running", name: "Running", activity: "working" },
    { id: "attention", name: "Attention", activity: "needsYou" },
  ] } }], []);
  return (
    <View style={{ flex: 1 }}>
      <Sidebar groups={groups} active={{ projectId: "p", threadId: "t" }} select={() => {}} actions={["Search", "New"].map(label => ({ label, shortcut: "", onSelect: () => {} }))} open={false}
        close={() => {}} manage busy="" change={(change) => {
          if (change.operation === "renameThread") result.set("Submitted " + change.title);
          else result.set("Submitted " + change.operation);
        }} />
      <Text>{result()}</Text>
    </View>
  );
}
mount(() => <Window id="main" title="Rename"><ThreadRenameProbe /></Window>);
