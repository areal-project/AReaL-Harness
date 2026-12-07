import {
  Anchor,
  AppWindow,
  ArrowLeft,
  ArrowRight,
  Beaker,
  Bot,
  Camera,
  Clock,
  Cpu,
  Database,
  Gauge,
  GitFork,
  Home,
  Plug,
  Plus,
  Search,
  Server,
  Settings,
  Sidebar,
  Smartphone,
  SquarePen,
  Sun,
  Terminal,
  type KubaiIconComponent,
  type KubaiIconProps,
} from "kubai-icons-react/line";
import { useReducedMotion } from "./settings/applicationPreferences.js";

export type NavIconProps = Omit<KubaiIconProps, "title"> & {
  /** 激活态启用浅底填充变体，增强左侧主导航栏当前页辨识度。 */
  filled?: boolean;
};

// 统一桥接应用内 reducedMotion 设置与默认线宽，并默认经由父容器 data-kubai-trigger 触发动效，
// 避免被 Button 的 [&_svg]:pointer-events-none 阻断。
function createNavIcon(Icon: KubaiIconComponent, defaultSize = 16) {
  return function NavIcon({
    size = defaultSize,
    strokeWidth = 1.5,
    variant,
    filled = false,
    trigger,
    ...props
  }: NavIconProps) {
    const reducedMotion = useReducedMotion();
    const resolvedVariant = variant ?? (filled ? "solid-tint" : "outline");
    const resolvedTrigger = reducedMotion ? "none" : (trigger ?? "parent");
    return (
      <Icon
        size={size}
        strokeWidth={strokeWidth}
        variant={resolvedVariant}
        trigger={resolvedTrigger}
        {...props}
      />
    );
  };
}

// 工作台左侧应用导航栏（20px）
export const RailHomeIcon = createNavIcon(Home, 20);
export const RailTasksIcon = createNavIcon(Clock, 20);
export const RailPluginsIcon = createNavIcon(Plug, 20);
export const RailBotsIcon = createNavIcon(Bot, 20);
export const RailSettingsIcon = createNavIcon(Settings, 20);

// 左侧栏顶部固定控件（16px）
export const NavSidebarToggleIcon = createNavIcon(Sidebar, 16);
export const NavBackIcon = createNavIcon(ArrowLeft, 16);
export const NavForwardIcon = createNavIcon(ArrowRight, 16);
export const NavSearchIcon = createNavIcon(Search, 16);
export const NavNewTaskIcon = createNavIcon(SquarePen, 16);
export const NavAddProjectIcon = createNavIcon(Plus, 16);

// 设置页侧栏导航（16px）
export const NavSettingsGeneralIcon = createNavIcon(Settings, 16);
export const NavSettingsAppearanceIcon = createNavIcon(Sun, 16);
export const NavSettingsUsageIcon = createNavIcon(Gauge, 16);
export const NavSettingsPluginsIcon = createNavIcon(Plug, 16);
export const NavSettingsSnapshotsIcon = createNavIcon(Camera, 16);
export const NavSettingsBrowserIcon = createNavIcon(AppWindow, 16);
export const NavSettingsWorktreesIcon = createNavIcon(GitFork, 16);
export const NavSettingsHooksIcon = createNavIcon(Anchor, 16);
export const NavSettingsModelsIcon = createNavIcon(Cpu, 16);
export const NavSettingsSessionIcon = createNavIcon(Terminal, 16);
export const NavSettingsCloudIcon = createNavIcon(Server, 16);
export const NavSettingsTrajectoryIcon = createNavIcon(Database, 16);
export const NavSettingsMobileIcon = createNavIcon(Smartphone, 16);
export const NavSettingsLabsIcon = createNavIcon(Beaker, 16);
