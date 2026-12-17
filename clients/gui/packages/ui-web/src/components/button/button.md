---
id: button
title: Button
summary: 发出一次动作或打开入口，外观不代表业务已经受理。
status: stable
entry: index
layer: core
category: actions
aliases: ["按钮"]
related: ["disclosure"]
---

# Button 按钮

## 何时使用

| 场景 | 选择 |
| --- | --- |
| 提交、打开或执行一次动作 | Button |
| 正文或标题内可换行的链接动作 | 使用 `variant="prose-link"` 和 `size="none"` 继承上下文字体，由文字子节点控制下划线，避免影响相邻图标 |
| 按需展开阅读 | [Disclosure](../disclosure/disclosure.md) |
| `R-BUTTON-001` 持续状态/取值选择 | 原 Switch / Select，不用按钮模拟 |

## 示例

[组件目录与生成API](../../../../../renderer/design-system.html?ui-library#component-button)；[对话组合](../../../../../renderer/design-system.html?conversation-system)。文档站会嵌入该组件的独立可操作示例，原文与实现同目录，Props不另抄一份。
