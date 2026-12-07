import type { SVGProps } from "react";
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
  /** 激活态启用填充/浅底变体，增强左侧主导航栏当前页辨识度。 */
  filled?: boolean;
};

// 统一桥接应用内 reducedMotion 设置与默认线宽，并默认经由父容器 data-kubai-trigger 触发动效，
// 避免被 Button 的 [&_svg]:pointer-events-none 阻断。
function createNavIcon(Icon: KubaiIconComponent, defaultSize = 16, defaultStrokeWidth = 1.5) {
  return function NavIcon({
    size = defaultSize,
    strokeWidth = defaultStrokeWidth,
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

// 首页小房子沿用原版饱满圆润的 20×20 几何，通过分层拱门在父按钮悬停时推开并微弹。
const HOME_FILLED_PATH =
  "M9.16359 2.63179C9.7105 2.48208 10.2885 2.48214 10.8355 2.63179L11.0855 2.7148C11.212 2.76439 11.3333 2.82555 11.4546 2.89351C11.5671 2.95641 11.6803 3.02484 11.7935 3.10152C12.1006 3.30956 12.4552 3.5894 12.8902 3.93257L17.0786 7.23823L17.3316 7.43843V7.44038L18.3277 8.22749C18.6159 8.45506 18.6655 8.87284 18.438 9.16109C18.2104 9.44919 17.7916 9.49799 17.5034 9.27046L17.3316 9.13472V14C17.3316 14.4554 17.3325 14.8372 17.3071 15.1484C17.2811 15.4674 17.2242 15.771 17.0777 16.0585C16.8542 16.497 16.4975 16.8535 16.0591 17.0771C15.7716 17.2236 15.4679 17.2805 15.1489 17.3066C14.8378 17.332 14.4559 17.332 14.0005 17.332H12.0435V14.1669C12.0435 13.0387 11.1287 12.1234 10.0005 12.123C8.87201 12.123 7.95656 13.0384 7.95656 14.1669V17.332H6.00051C5.54496 17.332 5.1623 17.332 4.85109 17.3066C4.53232 17.2805 4.22932 17.2234 3.94191 17.0771C3.50329 16.8536 3.14594 16.4971 2.92238 16.0585C2.7759 15.771 2.71994 15.4673 2.69387 15.1484C2.66847 14.8372 2.66848 14.4554 2.66848 14V9.13277L2.49465 9.27046C2.20648 9.49779 1.78862 9.44906 1.56105 9.16109C1.33363 8.87297 1.38258 8.45514 1.67043 8.22749L2.66848 7.43941L2.92141 7.23823L7.10891 3.93355C7.54367 3.59031 7.89757 3.31064 8.20461 3.10249C8.23921 3.07904 8.27472 3.05734 8.3091 3.03511C8.38762 2.98434 8.46593 2.93742 8.54445 2.89351C8.74385 2.78197 8.94502 2.69167 9.16359 2.63179Z";
const HOME_OUTLINE_PATH =
  "M9.16491 2.63173C9.71169 2.48215 10.289 2.48212 10.8358 2.63173C11.1778 2.72543 11.48 2.8889 11.7938 3.10145C12.1009 3.3095 12.4556 3.58934 12.8905 3.93251L17.079 7.23817L17.3319 7.43837V7.44032L18.329 8.22841C18.6169 8.45595 18.6666 8.87383 18.4393 9.162C18.2118 9.4502 17.793 9.49877 17.5048 9.27138L17.3319 9.13466V13.9999C17.3319 14.4554 17.3329 14.8371 17.3075 15.1483C17.2814 15.4673 17.2245 15.7709 17.078 16.0585C16.8546 16.4969 16.4978 16.8535 16.0594 17.077C15.772 17.2235 15.4682 17.2804 15.1493 17.3065C14.8382 17.3319 14.4562 17.3319 14.0008 17.3319H11.4188V13.9579C11.4186 13.175 10.7837 12.5404 10.0008 12.5399C9.21764 12.5399 8.58209 13.1747 8.5819 13.9579V17.3319H6.00084C5.54535 17.3319 5.16262 17.3319 4.85143 17.3065C4.53266 17.2805 4.22966 17.2234 3.94225 17.077C3.5036 16.8535 3.14627 16.4971 2.92272 16.0585C2.77621 15.7709 2.72027 15.4673 2.6942 15.1483C2.6688 14.8371 2.66881 14.4554 2.66881 13.9999V9.13466L2.49596 9.27138C2.20783 9.49885 1.79002 9.44991 1.56237 9.162C1.33486 8.87382 1.3837 8.45603 1.67174 8.22841L2.66881 7.44032V7.43837L2.92174 7.23817L7.1112 3.93251C7.54597 3.58945 7.89989 3.30942 8.2069 3.10145C8.52085 2.88883 8.82275 2.7254 9.16491 2.63173ZM9.99596 3.8495C9.91933 3.84967 9.84263 3.85439 9.76647 3.86415C9.68232 3.87496 9.59887 3.89241 9.51647 3.91493C9.42142 3.94095 9.31925 3.98378 9.19127 4.05556C9.12054 4.09534 9.04147 4.14337 8.95202 4.20399C8.69423 4.37873 8.38416 4.62336 7.93444 4.97841L3.99889 8.08485V13.9999C3.99889 14.4775 3.99942 14.7964 4.0194 15.0409C4.03875 15.2773 4.07319 15.3861 4.10827 15.455C4.20432 15.6432 4.35748 15.7965 4.54577 15.8925C4.61466 15.9275 4.72363 15.962 4.95983 15.9813C5.20432 16.0013 5.52348 16.0018 6.00084 16.0018H7.25182V13.9579C7.25201 12.4402 8.4831 11.2099 10.0008 11.2099C11.5182 11.2103 12.7487 12.4405 12.7489 13.9579V16.0018H14.0008C14.478 16.0018 14.7965 16.0013 15.0409 15.9813C15.277 15.962 15.3861 15.9275 15.4549 15.8925C15.6432 15.7964 15.7975 15.6433 15.8934 15.455C15.9285 15.3861 15.962 15.2772 15.9813 15.0409C16.0013 14.7964 16.0018 14.4775 16.0018 13.9999V8.08388L12.0673 4.97841C11.6172 4.6231 11.3066 4.37881 11.0487 4.20399C10.7979 4.034 10.6327 3.95536 10.4852 3.91493C10.3662 3.88233 10.2442 3.86252 10.1219 3.85438C10.08 3.8516 10.038 3.8494 9.99596 3.8495Z";
const HOME_DOOR_LEAF_PATH = "M8.55 16.9V14.1A1.45 1.45 0 0 1 11.45 14.1V16.9Z";
const HOME_DOOR_GLOW_PATH = "M8.25 17.2V14.1A1.75 1.75 0 0 1 11.75 14.1V17.2Z";

export function RailHomeIcon({
  size = 20,
  filled = false,
  className,
  ...props
}: Omit<SVGProps<SVGSVGElement>, "title"> & { size?: number; filled?: boolean }) {
  const reducedMotion = useReducedMotion();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="currentColor"
      overflow="visible"
      aria-hidden="true"
      data-filled={filled || undefined}
      data-reduced-motion={reducedMotion || undefined}
      className={className ? `rail-home-icon ${className}` : "rail-home-icon"}
      {...props}
    >
      <g className="rail-home-shell">
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d={filled ? HOME_FILLED_PATH : HOME_OUTLINE_PATH}
        />
        <path className="rail-home-door-glow" d={HOME_DOOR_GLOW_PATH} fill="currentColor" />
        <path
          className="rail-home-door-leaf"
          d={HOME_DOOR_LEAF_PATH}
          fill="currentColor"
          fillOpacity={filled ? 0.22 : 0.18}
        />
      </g>
    </svg>
  );
}

// 工作台左侧应用导航栏（20px；1.75 线宽与饱满版首页小房子保持视觉重量均衡）
export const RailTasksIcon = createNavIcon(Clock, 20, 1.75);
export const RailPluginsIcon = createNavIcon(Plug, 20, 1.75);
export const RailBotsIcon = createNavIcon(Bot, 20, 1.75);
export const RailSettingsIcon = createNavIcon(Settings, 20, 1.75);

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
