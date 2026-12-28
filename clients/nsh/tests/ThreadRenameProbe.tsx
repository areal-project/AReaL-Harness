import { mount, Text, View, signal } from "nsh";
import { Sidebar } from "../features/sidebar/Sidebar";
import { projectIndex } from "../features/sidebar";

export default function ThreadRenameProbe() {
  const result = signal("");
  const groups = projectIndex([{ projectId: "p", summaries: { items: [{ id: "t", name: "Before" }] } }], []);
  return (
    <View style={{ flex: 1 }}>
      <Sidebar demo groups={groups} active={null} select={() => {}} actions={[]} open={false}
        close={() => {}} manage busy="" change={(change) => {
          if (change.operation === "renameThread") result.set("Submitted " + change.title);
        }} />
      <Text>{result()}</Text>
    </View>
  );
}
import { Window } from "nsh/desktop";
mount(() => <Window id="main" title="Rename"><ThreadRenameProbe /></Window>);
