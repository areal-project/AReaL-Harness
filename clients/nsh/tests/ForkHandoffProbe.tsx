import { mount, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { AppShell } from "../app-shell/AppShell";
import { ChatFeature } from "../features/chat/ChatFeature";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";

const adapter = createDeterministicTestAdapter();
adapter.liveServiceGeneration = () => "svc-1";
const subscribe = adapter.subscribeShell;
let refreshSummary: () => void;
adapter.subscribeShell = (listener) =>
  subscribe((frame) => {
    const projects = frame.snapshot?.projects as { summaries: { items: unknown[] } }[];
    projects[0].summaries.items.push(
      { id: "child", parentThreadId: "thread-stage0" },
      { id: "side", conversation: { kind: "side" } },
    );
    refreshSummary = () => listener({ ...frame, sequence: frame.sequence + 1 });
    listener(frame);
  });
const open = adapter.openThread;
adapter.openThread = (...args) =>
  ["child", "side", "thread-stage0-alt"].includes(args[1]) ? new Promise(() => {}) : open(...args);
adapter.deferred = () => ({
  connectionId: "conn-stage0",
  watch: () => () => {},
  async send() {
    throw Error("unexpected send");
  },
  async cancel() {
    throw Error("unexpected cancel");
  },
  async read() {
    throw Error("unexpected read");
  },
});
mount(() => (
  <Window id="main" title="Fork handoff">
    <AppShell
      demo
      adapter={adapter}
      slots={{
        chat: (props) => (
          <View style={{ flex: 1 }}>
            <Text>{props.threadId}</Text>
            <Button testID="lateSummary" onPress={() => refreshSummary()}>Refresh summary</Button>
            {["child", "side", "thread-stage0-alt"].map((threadId) => (
              <Button
                testID={"open-" + threadId}
                onPress={() =>
                  props.onOpenForkThread?.({
                    projectId: props.projectId,
                    sourceThreadId: props.threadId,
                    threadId,
                    requestId: "fork-" + threadId,
                  })
                }
              >
                {threadId}
              </Button>
            ))}
            <Button
              testID="handoff"
              onPress={() =>
                props.onOpenForkThread?.({
                  projectId: props.projectId,
                  sourceThreadId: props.threadId,
                  threadId: "new-child",
                  requestId: "fork-1",
                })
              }
            >
              Fork
            </Button>
            <ChatFeature
              {...props}
              demo={props.threadId === "thread-stage0" || props.threadId === "new-child"}
            />
          </View>
        ),
      }}
    />
  </Window>
));
