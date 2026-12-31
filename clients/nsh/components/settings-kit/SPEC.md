# NSH Native Settings & Tasks Component Kit Spec (`settings-kit`)

本规范先于页面代码锁定 **4 条可执行组件工艺纪律**，供 `clients/nsh/components/settings-kit/`、`clients/nsh/features/settings/` 与 `clients/nsh/features/tasks/` 共同遵守，并由静态测试 [SettingsKitDiscipline.test.ts](../../tests/SettingsKitDiscipline.test.ts) 在 `verify.sh logic` 中自动拦截违规。

---

## 4 条可执行工艺纪律

1. **Spec First**：每个导出的 L3 组合原语必须在本文档拥有独立 `## <ComponentName>` 章节与完整 Props / Event / Token 表，缺失即由静态测试失败拦截。
2. **100% 官方 `nsh-longbridge` 原子控件**：所有交互控件必须来自钉定版本 `nsh-longbridge`（`Button`、`Switch`、`Select`、`Input`、`Textarea`、`Tabs`、`ToggleGroup`、`Dialog`、`Sheet`、`Alert`、`Badge`、`Separator`、`Empty`、`Tooltip`、`DropdownMenu`、`ScrollArea`、`Card`、`DescriptionList`、`Spinner` 等），天然继承键盘焦点环、Esc 关闭、hover/active 态与可访问性角色；禁止手写可点击 `<View>` 替代标准控件。
3. **零字面量颜色 / 全语义 Design Tokens**：`components/settings-kit/`、`features/settings/` 与 `features/tasks/` 的 `.ts/.tsx` 源码中严禁出现任何十六进制色值或 `rgb(...)`/`rgba(...)`/`hsl(...)` 颜色字面量；所有色彩与排版严格消费 `surfacePalette(colorScheme())`、`tokens`、`ui-kit/design` 与 `nsh-longbridge` 语义令牌，确保 Light / Dark 双向零漂移。
4. **L3 组合原语极简契约 + 独立多态 Gallery**：每个导出 `settings-kit` 组件的 `Props` 接口字段数严格 `<= 8`；模式全部使用字符串联合类型（禁止布尔爆炸）；语言按激活 locale 全量一致（禁止中英混拼）；禁止双层冗余标题栏；配套独立 Light / Dark 多态 Gallery 纳入视觉离屏门禁。

### 统一 4 变体按钮语法（`nsh-longbridge` `Button`，统一 `size="sm"`）

- **Primary**（`variant="default" size="sm"`）：单页最多 1 个主提交 CTA（如 `+ Add provider`、弹窗 `Save`）。
- **Secondary / Row Action**（`variant="outline" size="sm"`）：右对齐带描边的行级或表单操作（如 `Configure`、`Fetch models`、`Test`、`Complete migration`），禁止全宽灰条。
- **Quiet / Utility**（`variant="ghost" size="sm"`）：图标按钮（如 `Refresh`）、渐进披露触发（`Migrate >`、`Advanced >`）与弹窗取消。
- **Destructive**（`variant="destructive" size="sm"`）：破坏性动作必须配二次确认弹窗（如 `Remove provider`、`Sign out`、`Reset storage…`）。

---

## L3 组合原语 API 契约

## SettingsShell

左固定宽导航栏（`224pt`，支持 macOS 50% 毛玻璃与失焦实色回退）+ 右居中滚动阅读区（Cuvii 舒适阅读栏宽 `640pt`），无嵌套冗余标题栏。

| Prop | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `navItems` | `readonly SettingsNavItem[]` | 是 | 左侧导航项列表（id、label、icon（支持 Lucide globe）、badge?） |
| `activeId` | `string` | 是 | 当前激活页面 ID |
| `onSelect` | `(id: string) => void` | 是 | 导航切换回调 |
| `header` | `SettingsShellHeader` | 否 | 右侧阅读区标题、副标题与尾操作槽 |
| `footer` | `JSX.Element` | 否 | 左侧导航底栏槽 |
| `testID` | `string` | 否 | 根节点测试标识 |
| `children` | `JSX.Element` | 是 | 当前页面内容 |

- **Events**: `onSelect(id)`
- **Atomic Controls**: `nsh-longbridge` `Button` (`variant="ghost"` + `selected`), `Badge`, `Separator`
- **Semantic Tokens**: `surfacePalette(scheme).bg / sidebarBg / border / text / muted`, `sidebarSurfaceTint(scheme)`, `navSelectedFill(scheme)`, `tokens.spacing / typography`

## SettingsGroup

Alma 内嵌分组卡片与 Cuvii 非对称节间距（`22pt` 节间顶部留白 / `6pt` 标题至卡片间距，`12px` 静音中字重标题，`12pt` 连续超椭圆圆角、`0.5pt` 细线描边、`L2` 卡片底色、`14pt` 水平内边距）。

| Prop | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `title` | `string` | 是 | 分区标题 |
| `subtitle` | `string` | 否 | 分区说明 |
| `action` | `JSX.Element` | 否 | 标题右侧操作槽 |
| `testID` | `string` | 否 | 测试标识 |
| `children` | `JSX.Element` | 是 | 分组行内容 |

- **Atomic Controls**: `nsh-longbridge` `Card`, `CardContent`
- **Semantic Tokens**: `surfacePalette(scheme).surface / border / text / muted`, `tokens.spacing / radius / typography`

## SettingsSwitch

基于 `nsh-longbridge` 的受控开关。选中时使用 `indicatorTokens.json` 的轨道与滑块配色。

| Prop | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `checked` | boolean | 否 | 选中状态 |
| `disabled` | boolean | 否 | 禁用交互 |
| `size` | SwitchProps["size"] | 否 | 尺寸 |
| `accessibilityLabel` | string | 否 | 朗读名称 |
| `testID` | string | 否 | 测试标识 |
| `onChange` | SwitchProps["onChange"] | 否 | 通知新的选中状态 |

## SettingsSearchInput

带搜索图标的受控输入框，统一使用搜索角色。

| Prop | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `value` | string | 否 | 当前搜索词 |
| `placeholder` | string | 否 | 空输入提示 |
| `disabled` | boolean | 否 | 禁用交互 |
| `size` | InputProps["size"] | 否 | 尺寸，默认 sm |
| `accessibilityLabel` | string | 否 | 朗读名称 |
| `testID` | string | 否 | 测试标识 |
| `onChange` | InputProps["onChange"] | 否 | 通知搜索词变化 |

## SettingsRow

左侧标题与次级说明、右侧控件槽、可选下方展开详情槽与一致的 `0.5pt` 细分隔线，最小行高 `48pt`（上下内边距 `12pt`）。

| Prop | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `title` | `string` | 是 | 设置项标题 |
| `description` | `string` | 否 | 静音次级描述 |
| `control` | `JSX.Element` | 否 | 右侧控件槽（`Switch`/`Select`/`Button`/`Badge` 等） |
| `detail` | `JSX.Element` | 否 | 下方扩展编辑/状态槽（如 `Input`/`InlinePathField`） |
| `divider` | `boolean` | 否 | 是否在行顶绘制 `Separator`（默认 `false`） |
| `disabled` | `boolean` | 否 | 禁用态弱化呈现 |
| `testID` | `string` | 否 | 测试标识 |

- **Atomic Controls**: `nsh-longbridge` `Separator`
- **Semantic Tokens**: `surfacePalette(scheme).text / muted`, `tokens.spacing / typography`

## InlinePathField

路径展示/输入框与紧邻的原生文件夹选择按钮（调用 `NSOpenPanel` / `FileDialog.openFolder`）。

| Prop | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `value` | `string` | 是 | 当前路径值 |
| `placeholder` | `string` | 否 | 占位文案 |
| `onChange` | `(value: string) => void` | 否 | 路径文本变更回调 |
| `onPickFolder` | `() => void` | 否 | 触发原生 `NSOpenPanel` 目录选择回调 |
| `browseLabel` | `string` | 否 | 浏览按钮文案（默认跟随当前 locale） |
| `disabled` | `boolean` | 否 | 禁用输入与目录选择 |
| `readonly` | `boolean` | 否 | 只读展示（仍可选中复制，禁用编辑） |
| `testID` | `string` | 否 | 测试标识 |

- **Events**: `onChange(value)`, `onPickFolder()`
- **Atomic Controls**: `nsh-longbridge` `Input`, `Button` (`variant="outline"`, `size="sm"`, `icon="folder"`)
- **Semantic Tokens**: `nsh-longbridge` `input-*` / `button-*`, `tokens.spacing`

## SettingsNotice

低干扰行内状态/错误/只读提示条，永不使用高饱和侵入式全宽横幅。

| Prop | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `tone` | `"info" \| "warning" \| "error" \| "success"` | 是 | 联合语义语气 |
| `title` | `string` | 否 | 可选标题 |
| `message` | `string` | 是 | 说明文案 |
| `action` | `JSX.Element` | 否 | 右侧操作槽（如核对状态/重试按钮） |
| `compact` | `boolean` | 否 | 紧凑内边距模式 |
| `testID` | `string` | 否 | 测试标识 |

- **Atomic Controls**: `nsh-longbridge` `Alert`, `AlertTitle`, `AlertDescription`, `AlertAction`
- **Semantic Tokens**: `nsh-longbridge` `alert-*` 语义色板

## RunStatusBadge

统一任务与运行状态徽章，基于 `nsh-longbridge` `Badge` 与联合状态枚举。

| Prop | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `status` | `TaskRunStatus` | 是 | 联合状态值（`queued`/`running`/`waitingForInput`/`waitingForAgents`/`paused`/`blocked`/`completed`/`failed`/`cancelled`/`idle`） |
| `label` | `string` | 否 | 自定义覆盖文案 |
| `presentation` | `"default" \| "dot"` | 否 | 胶囊或圆点展示形态 |
| `testID` | `string` | 否 | 测试标识 |

- **Atomic Controls**: `nsh-longbridge` `Badge`
- **Semantic Tokens**: `nsh-longbridge` `badge-*` 语义变体

## TaskListRow

Codex Desktop 风格定时任务行：完整可读标题（允许多行自然换行，禁止过早单行截断）、调度摘要、工作区徽章、启用开关、立即运行与详情操作。

| Prop | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `title` | `string` | 是 | 任务完整目标标题 |
| `scheduleText` | `string` | 是 | 人类可读调度摘要 |
| `workspaceLabel` | `string` | 否 | 项目或独立工作区标签 |
| `status` | `TaskRunStatus` | 是 | 最新运行或暂停状态 |
| `metaText` | `string` | 否 | 最近运行时间/统计元信息 |
| `enabled` | `boolean` | 是 | 任务启用态（非暂停） |
| `actions` | `TaskListRowActions` | 是 | 行交互回调与禁用门控对象 |
| `testID` | `string` | 否 | 测试标识 |

- **Events**: `actions.onToggleEnabled(next)`, `actions.onRunNow()`, `actions.onSelect()`
- **Atomic Controls**: `nsh-longbridge` `Badge`, `Switch`, `Button` + `RunStatusBadge`
- **Semantic Tokens**: `surfacePalette(scheme).surface / surfaceElevated / border / text / muted`, `navSelectedFill(scheme)`, `tokens.spacing / radius / typography`

## TaskDetailSheet

基于 `nsh-longbridge` `Sheet` 的原生侧滑详情抽屉，用于查看完整任务元信息、运行列表及 `inspectorOnly` 回退详情。

| Prop | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `open` | `boolean` | 是 | 受控展开态 |
| `onOpenChange` | `(open: boolean) => void` | 是 | 关闭/展开回调（含 Esc 与遮罩点击） |
| `title` | `string` | 是 | 抽屉标题 |
| `subtitle` | `string` | 否 | 抽屉副标题 |
| `footer` | `JSX.Element` | 否 | 底部操作槽 |
| `testID` | `string` | 否 | 测试标识 |
| `children` | `JSX.Element` | 是 | 抽屉正文内容 |

- **Events**: `onOpenChange(open)`
- **Atomic Controls**: `nsh-longbridge` `Sheet`, `SheetContent`, `SheetHeader`, `SheetTitle`, `SheetDescription`, `SheetFooter`, `ScrollArea`
- **Semantic Tokens**: `nsh-longbridge` `sheet-*`, `tokens.spacing`

## SettingsKitGallery

独立多态组件陈列室，集中验证正常态、禁用态、错误态、长标题换行态与只读提示在 Light / Dark 双主题下的渲染一致性。

| Prop | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `locale` | `"en" \| "zh-CN"` | 否 | 预览语言（默认 `"en"`） |
| `testID` | `string` | 否 | 测试标识 |

- **Atomic Controls**: 组合全部 8 个 `settings-kit` L3 原语与 `nsh-longbridge` `Switch`、`Select`、`Button`、`Separator`
- **Semantic Tokens**: 100% 语义令牌
