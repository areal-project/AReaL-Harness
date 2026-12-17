export const LAYOUT_ROLES = Object.freeze([
  "clipped-media",
  "clipped-preview",
  "fade-mask",
  "overlay-affordance",
  "badge-anchor",
  "edge-resizer",
  "bleed-divider",
]);

const shellOwners = new Set([
  "renderer/src/AgentIdentity.tsx",
  "renderer/src/app-shell/ApplicationNavigation.tsx",
  "renderer/src/app-shell/SidePane.tsx",
  "renderer/src/app-shell/SidePaneTabTrigger.tsx",
  "renderer/src/bots/BotRoster.tsx",
  "renderer/src/views/WorkbenchChrome.tsx",
]);

export function ownsLayoutRole(file: string) {
  return (
    file.startsWith("packages/ui-web/src/") ||
    file.startsWith("packages/harness-ui/src/") ||
    shellOwners.has(file)
  );
}
