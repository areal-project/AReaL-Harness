import { SessionBridge } from "areal-nsh-native";
import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import { ChatFeature } from "../features/chat/ChatFeature";
import {
  createDeterministicTestAdapter,
  createOrdinaryHostWsAdapter,
} from "../transports/localHostTransport";

const live = !!process.env.AREAL_NSH_TICKET_FILE;
const adapter = live
  ? createOrdinaryHostWsAdapter(() => JSON.parse(new SessionBridge().readLocalHostTicket()))
  : createDeterministicTestAdapter();
mount(() => (
  <Window id="main" title="AReaL Harness NSH" defaultSize={{ width: 1120, height: 740 }}>
    <AppShell
      demo={!live}
      adapter={adapter}
      slots={{ chat: (props) => <ChatFeature {...props} initialDraft="" richEditorProbe /> }}
    />
  </Window>
));
