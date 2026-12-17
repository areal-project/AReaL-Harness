---
id: task-list-item
title: MemoTaskItem
summary: 任务行的标题、状态、工作区身份与动作。
status: stable
entry: compositions
layer: workbench
category: composition
aliases: ["任务行的标题、状态、工作区身份与动作"]
related: ["button"]
exports: ["MemoTaskItem"]
---

# MemoTaskItem 任务行的标题、状态、工作区身份与动作

## 何时使用

任务行的标题、状态、工作区身份与动作，沿现有生产用途。

## 组成

本合同覆盖MemoTaskItem。API由同目录TS声明生成，复合组件共用一份合同。

## 状态

引用 [R-UI-COMMON-009](../../../../ui-web/README.md#共同合同)。

## 行为

引用 [R-UI-COMMON-010](../../../../ui-web/README.md#共同合同)。

## 内容

引用 [R-UI-COMMON-011](../../../../ui-web/README.md#共同合同)。

## 可访问性

引用 [R-UI-COMMON-012](../../../../ui-web/README.md#共同合同)。

## 示例

[组件目录与可操作实例](../../../../../renderer/design-system.html?ui-library#component-task-list-item)。真实业务路径沿原生产专项验证。

## Worktree 身份

`WT-IDENTITY-01`（WT-R04～06）：会话名称仍为侧栏主内容；尾部以一个紧凑 GitFork 标明 Worktree。不得为每个会话常驻第二行 UUID 分支或完整路径。正在准备时可以显示准备态，已绑定后才标为“在 Worktree 工作”，取消且未绑定不能留下成功标识。**检查：**`clients/gui/packages/harness-ui/src/workbench/task-list-item/task-list-item.test.tsx`

标识使用可读名称 / tooltip，说明“Worktree”、当前状态与完整分支；目录在工作区详情可读。Worktree 与云端标识并排展示，与未读点、运行状态分别占位。颜色只辅助状态，减弱动效后仍能区分正在准备与已绑定。

## 单行状态与按需详情

行高使用 `--spacing-control`，标题起点与右侧状态槽保持固定。状态优先级为待更新、等待处理（静态琥珀点）、运行中（灰色旋转弧线）、未读异常（琥珀感叹号）、普通未读（蓝点）与空白。已读异常保留历史记录，侧栏清除提醒；等待处理不受已读状态影响。减弱动效后运行弧线停止旋转。

阶段说明（`stageText`）与更新时间（`metaTitle` / `metaText`）放入整行 tooltip，鼠标悬停和键盘聚焦均可查看；不生成第二行或常驻时间。Worktree 与云端身份继续并排显示。悬停只出现一个菜单入口，重命名、置顶、已读和归档沿原回调执行；运行中与待处理会话的归档入口保留禁用说明。**检查：**`clients/gui/packages/harness-ui/src/workbench/task-list-item/task-list-item.test.tsx`
