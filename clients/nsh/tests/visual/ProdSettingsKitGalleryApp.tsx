import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { SettingsKitGallery } from "../../components/settings-kit";
import { WINDOW_BACKDROP } from "../../ui-kit/design";

mount(() => (
  <Window
    id="main"
    title="NSH Settings Kit Gallery"
    backdrop={WINDOW_BACKDROP}
    defaultSize={{ width: 1120, height: 900 }}
  >
    <SettingsKitGallery />
  </Window>
));
