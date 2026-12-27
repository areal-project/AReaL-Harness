import { cleanup, List, mount, signal, Text, untracked, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { Rows } from "../features/chat/rows";

function rows(id: string, previous?: Rows) {
  return new Rows({
    threadId: "thread", freshness: "fresh", canSend: true, pendingUnknownCount: 0,
    turns: [{ id: "turn", status: "inProgress", items: ["userMessage", "agentMessage"].map(type => ({
      id: id + "-" + type, type, text: type,
    })) }],
  }, previous);
}

mount(() => {
  const data = signal(rows("local"));
  const result = signal("");
  let mounted = 0, disposed = 0;
  return (
    <Window id="main" title="Promotion">
      <View style={{ flex: 1 }}>
        <Button testID="promote" onPress={() => data.set(rows("host", data()))}>Promote</Button>
        <Button testID="inspect" onPress={() => result.set(`mounted=${mounted} disposed=${disposed}`)}>Inspect</Button>
        <Text>{result()}</Text>
        <List each={data()} keyExtractor={Rows.renderKey} style={{ flex: 1 }}>
          {(row) => {
            if (untracked(() => row().type) !== "turnActivity") {
              mounted++;
              cleanup(() => { disposed++; });
            }
            return <Text>{row().itemId}</Text>;
          }}
        </List>
      </View>
    </Window>
  );
});
