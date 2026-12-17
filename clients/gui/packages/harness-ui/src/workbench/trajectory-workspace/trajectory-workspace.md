---
id: trajectory-workspace
title: TrajectoryWorkspace
summary: 轨迹时间轴、事件账本与可调整宽度的记录检查器。
status: stable
entry: compositions
layer: workbench
category: composition
aliases: ["轨迹检查器"]
related: ["side-pane-frame"]
---

# TrajectoryWorkspace 轨迹检查

## 何时使用

在工作台内按回合检查模型调用、工具结果和嵌套执行。工具栏与时间轴保持可见，账本独立滚动。

## 组成

根节点接收面板名称、焦点引用和键盘事件。Split 的正文承载账本，inspector 插槽展示当前记录、原始结果和可展开的数据树。选择、筛选与读取状态由调用方维护。

## 状态

宽栏并排显示，窄栏收起类型文字并将详情置于账本上方。关闭详情后保留账本位置。

## 可访问性

调用方为记录提供可聚焦的触发器和名称，保留键盘关闭、查找与定位行为。

## 示例

[轨迹面板](../../../../../renderer/src/ModelTrajectoryPane.tsx) 在数据到达前展示加载状态，选中记录后填充检查器。
