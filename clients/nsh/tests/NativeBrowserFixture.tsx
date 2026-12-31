import { BrowserSlot } from "../app-shell/BrowserSlot";
import { WindowFocusGuard } from "../shared/focusGuard";

export function NativeBrowserFixture() {
  return <BrowserSlot projectId={() => "project"} serviceGeneration={() => "service"}
    visible={() => true} focusGuard={new WindowFocusGuard()} reveal={() => {}} />;
}
