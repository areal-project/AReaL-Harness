import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "./app-shell/AppShell";
import { createDeterministicTestAdapter } from "./transports/localHostTransport";

const defaultAdapter = createDeterministicTestAdapter();

export function createDemoApp() {
  return () => (
    <Window id="main">
      {() => (
        <AppShell
          adapter={defaultAdapter}
          projectId="proj-stage0"
          threadId="thread-stage0"
        />
      )}
    </Window>
  );
}

mount(createDemoApp());
