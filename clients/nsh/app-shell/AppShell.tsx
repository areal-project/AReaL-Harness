import { View } from "nsh";
import { ChatFeature } from "../features/chat/ChatFeature";
import type { ChatHostAdapter } from "../features/chat/types";

export type AppShellProps = {
  adapter: ChatHostAdapter;
  projectId: string;
  threadId: string;
};

/**
 * `app-shell` 是唯一组合根：负责装配传输适配、能力投影与 Feature 入口。
 */
export function AppShell(props: AppShellProps) {
  return (
    <View style={{ flex: 1 }}>
      <ChatFeature
        adapter={props.adapter}
        projectId={props.projectId}
        threadId={props.threadId}
        capabilities={{
          canSend: true,
          canLoadHistory: true,
          canCheckReceipt: true,
        }}
      />
    </View>
  );
}
