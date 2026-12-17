# 组件与页面目录

`R-CATALOG-001` 此目录登记拥有者和覆盖，不复制组件 API 或所有页面文件名。路径指向生产代码；“已有”表示已在源码存在，不能推导真实服务、桌面或安装包验收通过。

<!-- BEGIN GENERATED: components -->

## 生产组件（生成）

用途和完整事实归 [registry.json](registry.json) 的 `components`；行为归就近合同。

| 生产成员与源码 |
| --- |
| [Checkbox](../packages/ui-web/src/components/checkbox/checkbox.tsx) |
| [NumberInput](../packages/ui-web/src/components/number-input/number-input.tsx) |
| [FileTrigger](../packages/ui-web/src/components/file-trigger/file-trigger.tsx) |
| [RadioGroup](../packages/ui-web/src/components/radio-group/radio-group.tsx) |
| [Slider](../packages/ui-web/src/components/slider/slider.tsx) |
| [Progress](../packages/ui-web/src/components/progress/progress.tsx) |
| [CopyButton](../packages/ui-web/src/components/copy-button/copy-button.tsx) |
| [Button](../packages/ui-web/src/components/button/button.tsx) |
| [ActionButton](../packages/ui-web/src/components/action-button/action-button.tsx) |
| [Switch](../packages/ui-web/src/components/switch/switch.tsx) |
| [Select](../packages/ui-web/src/components/select/select.tsx) |
| [SettingsPage](../packages/harness-ui/src/settings/settings-page/settings-page.tsx) |
| [SettingsSection](../packages/harness-ui/src/settings/settings-section/settings-section.tsx) |
| [SettingsGroupCard](../packages/harness-ui/src/settings/settings-group-card/settings-group-card.tsx) |
| [SettingsRow](../packages/harness-ui/src/settings/settings-row/settings-row.tsx) |
| [SettingsSelect](../packages/harness-ui/src/settings/settings-select/settings-select.tsx) |
| [SegmentedControl](../packages/ui-web/src/components/segmented-control/segmented-control.tsx) |
| [Disclosure](../packages/ui-web/src/components/disclosure/disclosure.tsx) |
| [SettingsDialog](../packages/harness-ui/src/settings/settings-dialog/settings-dialog.tsx) |
| [FeedbackNotice](../packages/ui-web/src/components/feedback-notice/feedback-notice.tsx) |
| [EmptySettings](../packages/harness-ui/src/settings/settings-dialog/settings-dialog.tsx) |
| [ConversationComposer](../renderer/src/ConversationComposer.tsx) |
| [ComposerSurface](../packages/harness-ui/src/conversation/composer-surface/composer-surface.tsx) |
| [DecisionCard](../packages/harness-ui/src/conversation/decision-card/decision-card.tsx) |
| [ApprovalRequest](../renderer/src/ApprovalRequest.tsx) |
| [Messages](../renderer/src/Messages.tsx) |
| [TurnExecution](../renderer/src/TurnExecution.tsx) |
| [ToolEvent](../renderer/src/ToolEvent.tsx) |
| [CollapsibleText](../packages/harness-ui/src/conversation/collapsible-text/collapsible-text.tsx) |
| [SideChatPane](../renderer/src/SideChatPane.tsx) |
| [TurnProgress](../renderer/src/TurnProgress.tsx) |
| [CommandDetails](../packages/harness-ui/src/conversation/command-details/command-details.tsx) |
| [AgentConversationPane](../renderer/src/AgentConversationPane.tsx) |
| [SentAttachment](../renderer/src/MessageAttachment.tsx) |
| [SettingsNavigation](../packages/harness-ui/src/workbench/settings-navigation/settings-navigation.tsx) |
| [SidePane](../renderer/src/app-shell/SidePane.tsx) |
| [SettingsSearchInput](../packages/harness-ui/src/settings/settings-search-input/settings-search-input.tsx) |
| [TaskContext](../packages/harness-ui/src/conversation/task-context/task-context.tsx) |
| [ActivityGroup](../packages/harness-ui/src/conversation/activity-group/activity-group.tsx) |
| [ActivityRow](../packages/harness-ui/src/conversation/activity-row/activity-row.tsx) |
| [ImageDisclosure](../packages/harness-ui/src/conversation/image-disclosure/image-disclosure.tsx) |
| [SubagentPanel](../packages/harness-ui/src/conversation/subagent-panel/subagent-panel.tsx) |
| [ThinkingStatus](../packages/harness-ui/src/conversation/thinking-status/thinking-status.tsx) |
| [ComposerToolbar](../packages/harness-ui/src/conversation/composer-toolbar/composer-toolbar.tsx) |
| [AttachmentCard](../packages/harness-ui/src/conversation/attachment-card/attachment-card.tsx) |
| [MarkdownBlockquote](../packages/harness-ui/src/conversation/markdown-blockquote/markdown-blockquote.tsx) |
| [MarkdownUnorderedList](../packages/harness-ui/src/conversation/markdown-list/markdown-list.tsx) |
| [MessageCodeBlock](../packages/harness-ui/src/conversation/message-code-block/message-code-block.tsx) |
| [MarkdownSurface](../packages/harness-ui/src/conversation/markdown-surface/markdown-surface.tsx) |
| [NativeContent](../packages/harness-ui/src/conversation/native-content/native-content.tsx) |
| [QuestionCard](../packages/harness-ui/src/conversation/question-card/question-card.tsx) |
| [ThreadSummaryPanel](../packages/harness-ui/src/conversation/thread-summary-panel/thread-summary-panel.tsx) |
| [WorkbenchShell](../packages/harness-ui/src/workbench/workbench-shell/workbench-shell.tsx) |
| [SidePaneFrame](../packages/harness-ui/src/workbench/side-pane-frame/side-pane-frame.tsx) |
| [SidePaneLauncher](../packages/harness-ui/src/workbench/side-pane-launcher/side-pane-launcher.tsx) |
| [TaskTitleOverflowText](../packages/harness-ui/src/workbench/task-title-overflow/task-title-overflow.tsx) |
| [MemoTaskItem](../packages/harness-ui/src/workbench/task-list-item/task-list-item.tsx) |
| [ResourceScope](../packages/harness-ui/src/workbench/resource-controls/resource-controls.tsx) |
| [ScheduledWorkspace](../packages/harness-ui/src/workbench/scheduled-workspace/scheduled-workspace.tsx) |
| [WorktreePicker](../packages/harness-ui/src/worktree/worktree-picker/worktree-picker.tsx) |
| [WorktreeStatus](../packages/harness-ui/src/worktree/worktree-status/worktree-status.tsx) |
| [WorktreeDirectory](../packages/harness-ui/src/worktree/worktree-directory/worktree-directory.tsx) |
| [WorktreeSettings](../packages/harness-ui/src/worktree/worktree-settings/worktree-settings.tsx) |
| [WorktreeWorkspace](../packages/harness-ui/src/worktree/worktree-workspace/worktree-workspace.tsx) |
| [Kbd](../packages/ui-web/src/components/kbd/kbd.tsx) |
| [Badge](../packages/ui-web/src/components/badge/badge.tsx) |
| [Callout](../packages/ui-web/src/components/callout/callout.tsx) |
| [EmptyState](../packages/ui-web/src/components/empty-state/empty-state.tsx) |
| [ConfirmDialog](../packages/ui-web/src/components/confirm-dialog/confirm-dialog.tsx) |
| [Sheet](../packages/ui-web/src/components/sheet/sheet.tsx) |
| [ComposerRequestStack](../packages/harness-ui/src/conversation/composer-request-stack/composer-request-stack.tsx) |
| [WorkedForDivider](../packages/harness-ui/src/conversation/worked-for-divider/worked-for-divider.tsx) |
| [ThreadFindBar](../packages/harness-ui/src/conversation/thread-find-bar/thread-find-bar.tsx) |
| [PopoverSidebar](../packages/harness-ui/src/workbench/popover-sidebar/popover-sidebar.tsx) |
| [AutomationTemplateDialog](../packages/harness-ui/src/workbench/automation-template-dialog/automation-template-dialog.tsx) |
| [ShortcutCapture](../packages/harness-ui/src/settings/shortcut-capture/shortcut-capture.tsx) |
| [Attachments](../packages/harness-ui/src/conversation/message-attachments/message-attachments.tsx) |
| [Attachment](../packages/harness-ui/src/conversation/message-attachments/message-attachments.tsx) |
| [AttachmentPreview](../packages/harness-ui/src/conversation/message-attachments/message-attachments.tsx) |
| [AttachmentInfo](../packages/harness-ui/src/conversation/message-attachments/message-attachments.tsx) |
| [AttachmentRemove](../packages/harness-ui/src/conversation/message-attachments/message-attachments.tsx) |
| [MarkdownTable](../packages/harness-ui/src/conversation/markdown-table/markdown-table.tsx) |
| [MarkdownTableHeader](../packages/harness-ui/src/conversation/markdown-table/markdown-table.tsx) |
| [MarkdownTableBody](../packages/harness-ui/src/conversation/markdown-table/markdown-table.tsx) |
| [MarkdownTableRow](../packages/harness-ui/src/conversation/markdown-table/markdown-table.tsx) |
| [MarkdownTableHead](../packages/harness-ui/src/conversation/markdown-table/markdown-table.tsx) |
| [MarkdownTableCell](../packages/harness-ui/src/conversation/markdown-table/markdown-table.tsx) |
| [TrajectoryWorkspace](../packages/harness-ui/src/workbench/trajectory-workspace/trajectory-workspace.tsx) |

<!-- END GENERATED: components -->

## 覆盖与缺口

| 范围 | 当前状态 | 后续修改时的边界 |
| --- | --- | --- |
| `R-CATALOG-002` Composer / DecisionCard / Side / Feedback CSS | 已有 Token 检查 | 沿用当前 `verify:design`；检查范围外不能宣称自动防漂移 |
| `R-CATALOG-003` 设置动作、Switch、二值/多值、详情 | 已有公共组件及预览 | 新增消费必须复用；页面迁移仍逐页验收 |
| 长文本、对话时间线 | 已有共享组件、静态预览与逐步投影题；目标见[信息流合同](patterns.md#对话信息流) | renderer题之外，E1已在隔离Electron/Core/Runtime覆盖命令、子代理、图片返回、阅读、完成、暂停UNKNOWN核查与GUI重开；供应商、原生视图和完整恢复矩阵仍未覆盖 |
| 资源列表与所有设置页面 | 组合规则已定义，未全量迁移 | 不虚构统一列表 API；只有本次修改触及的页面进入验收 |
| 结构化目录、页面合同、派生文档/预览目录 | 已接入 verify:design | 只核对引用、最低字段和生成一致性；不证明运行或 JSX 依从 |
| 全局 CSS、Tailwind 任意值、间接 inline style | 未全量自动覆盖 | 人工检查 owned diff；不通过增加豁免掩盖漂移 |
| Windows / Linux / Remote / 原生预览 | E4另验macOS同应用窗口往返及一个独立原生网页，保留内容/交互/隐藏证据 | 不能据此证明其它平台、跨应用/显示器、候选浮窗或原生文件预览 |

E1 真实对话、E2 指定连续动效及 E3 指定窗口/焦点/原生组合输入与新内容切片已有有界验收；E4补充原生网页与同应用窗口切片；独立候选窗口及完整 Electron 宿主、未关闭动效差异的后续覆盖按[推进计划](../../../design/archive/gui/roadmap.md)执行；计划阶段不能写为当前已通过范围。
