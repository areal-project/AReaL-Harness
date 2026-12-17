---
id: question-card
title: QuestionCard
summary: 聚焦一个问题的选择卡；选中与提交分离，长选项完整可读。
status: stable
entry: compositions
layer: conversation
category: decision
aliases: ["Ask User", "问题卡片", "追问"]
related: ["decision-card", "textarea", "button"]
exports: ["QuestionCard", "QuestionSummary"]
---

# QuestionCard 问题卡片

## 何时使用

`R-QUESTIONCARD-001` 展示当前需要回答的问题及选项。是否必答、自由回答、导航、提交与核对均沿宿主真实契约。

## 组成

DecisionCard、聚焦标题、原生radio列表、宿主提供的头部/页脚/反馈插槽。titleRef供宿主按题目切换恢复焦点。

## 状态

`R-QUESTIONCARD-002` 未选、已选、禁用/处理中；业务未确认和已受理由宿主投影，不能显示为已完成。**检查：**`clients/gui/packages/harness-ui/src/conversation/question-card/question-card.test.tsx`

## 内容

问题和选项完整换行；一个视图聚焦一题，多题进度与导航由宿主提供。必要操作留在正文滚动区外。

## 示例

[独立实例](../../../../../renderer/design-system.html?ui-library#component-question-card)与[决策预览](../../../../../renderer/design-system.html?content-system)使用同一包内组件。
