import { View, mount } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import { uiLocale } from "../shared/i18n";
import { TurnNavigationRail } from "../features/chat/TurnNavigationRail";
import { turnIndex } from "../features/chat/advancedProjection";
import { fixtureTurn } from "../features/chat/advancedFixtures";

const turns = [
  fixtureTurn,
  { ...fixtureTurn, id: "resume", continuedFromTurnId: fixtureTurn.id },
  { ...fixtureTurn, id: "missing", continuedFromTurnId: "unknown" },
  { ...fixtureTurn, id: "goal", goal: { origin: "continuation" } },
  { ...fixtureTurn, id: "user", items: [{ ...fixtureTurn.items[0], content: undefined, text: "继续第 8 轮" }] },
];
const rail = turnIndex(turns, turns.map(t => ({ turnId: t.id, key: t.id })));
mount(() => (
  <Window id="main" title="Rail" defaultSize={{ width: 400, height: 600 }}>
    <View style={{ flex: 1, flexDirection: "row" }}>
      <TurnNavigationRail rail={() => rail} activeTurnId={() => undefined} onJump={() => {}} />
      <Button testID="zh" onPress={() => uiLocale.set("zh-CN")}>中文</Button>
    </View>
  </Window>
));
