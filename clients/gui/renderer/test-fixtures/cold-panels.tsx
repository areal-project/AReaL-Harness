import { useCallback, useEffect, useState } from "react";
import { call, type Action, type PlatformServices, type Snapshot } from "../src/services";
import { PlatformReadProvider } from "../src/PlatformReadContext";
import { ExecutableSideChatPane } from "../src/ExecutableSideChatPane";
import { SideChatPane } from "../src/SideChatPane";
import { ScheduledTaskConversation } from "../src/ScheduledTaskConversation";
import { Messages } from "../src/Messages";

const noop = () => {};
const task = {
  id: "schedule",
  mode: "scheduled",
  name: "Schedule",
  status: "completed",
  runs: [{ id: "run-id", threadId: "run", status: "completed" }],
};

export function ColdPanels({ services }: { services: PlatformServices }) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [panel, setPanel] = useState("");
  const action = useCallback<Action>((name, params) => call(services, name, params), [services]);
  useEffect(() => {
    const release = services.onState(setSnapshot);
    void services.snapshot().then(setSnapshot);
    const select = (threadId: string) =>
      services.reads!.selectSession({ projectId: "home", threadId });
    Object.assign(window, { selectPanel: setPanel, selectMain: select });
    localStorage.setItem("areal-gui:side:v2:socket:early:early:selected", "side:v1");
    return release;
  }, [services]);
  const id = panel === "v1" ? "early" : panel === "cancel" ? "rapid" : "cold";
  const project = snapshot?.projects.find((value) => value.id === id);
  if (!project) return null;
  return (
    <PlatformReadProvider reads={services.reads}>
      <main
        data-panel={panel}
        style={{ height: "100vh", display: "flex", flexDirection: "column" }}
      >
        {panel === "v1" ? (
          <SideChatPane
            project={project}
            ownerId="socket"
            source={{ id, turns: [] }}
            stageSend={services.writes?.stageSend}
            action={action}
            dark={false}
            onPanel={noop}
            executionBlocked={false}
          />
        ) : panel === "run" ? (
          <ScheduledTaskConversation
            project={project}
            task={task}
            action={action}
            disabled={false}
            history={null}
            onClose={noop}
            onOpenThread={noop}
            renderResources={() => null}
            renderConversation={(owner, thread) => (
              <Messages
                project={owner}
                thread={thread}
                action={action}
                dark={false}
                onLink={noop}
                onFile={noop}
                onReview={noop}
                onAgent={noop}
                readTurnReview={async () => ({})}
              />
            )}
          />
        ) : (
          panel && (
            <ExecutableSideChatPane
              key={id}
              tab={{
                id: "side:v2",
                projectId: id,
                parentId: id,
                parentThreadId: id,
                slotId: "v2",
                requestId: "fixture",
                prompt: "",
                createdAt: 0,
                status: "live",
                childId: panel === "cancel" ? "cancel" : "v2",
                ordinal: 1,
              }}
              project={project}
              projects={snapshot!.projects}
              services={services}
              dark={false}
              active
              resource={panel === "agent" ? "agent:agent" : ""}
              executionBlocked={false}
              onNew={noop}
              onOpenResource={noop}
              onRemoveResource={noop}
              onBackToChat={noop}
              onBinding={noop}
              onInspectClose={noop}
              onRetry={noop}
              onRestore={() => false}
              onLive={noop}
            />
          )
        )}
      </main>
    </PlatformReadProvider>
  );
}
