import { cleanup, keymap } from "nsh";
import { Menu, Tray, Window } from "nsh/desktop";

export function shellActions(
  search: () => void,
  create: () => void,
  find: () => void,
  step: (direction: "next" | "prev") => void,
) {
  return [
    { label: "Search conversations", shortcut: "mod+k", onSelect: search },
    { label: "New conversation", shortcut: "mod+n", onSelect: create },
    { label: "Find in conversation", shortcut: "mod+f", onSelect: find },
    { label: "Next match", shortcut: "mod+g", onSelect: () => step("next") },
    { label: "Previous match", shortcut: "mod+shift+g", onSelect: () => step("prev") },
  ];
}
export type Actions = ReturnType<typeof shellActions>;
export function installActions(actions: Actions) {
  const bindings = actions.map((a) => keymap.bind(a.shortcut, a.onSelect, { when: "always" }));
  cleanup(() => bindings.forEach((stop) => stop()));
  if (!Window.get("main")) return;
  Menu.setApplicationMenu([
    { label: "AReaL", submenu: [{ role: "about" }, { role: "hide" }, { role: "quit" }] },
    { label: "Conversation", submenu: actions },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    { label: "Window", submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "close" }] },
  ]);
  Tray.set({
    title: [{ text: "AReaL" }],
    menu: actions.map(({ label, onSelect }) => ({
      label,
      onSelect: () => {
        Window.get("main")?.focus();
        onSelect();
      },
    })),
  });
  cleanup(() => {
    Tray.set(null);
    Menu.setApplicationMenu(null);
  });
}
