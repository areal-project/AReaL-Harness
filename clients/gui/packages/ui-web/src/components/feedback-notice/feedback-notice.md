---
id: feedback-notice
title: FeedbackNotice
summary: 带恢复动作与详情的持久状态。
status: stable
entry: index
layer: core
category: composition
aliases: ["带恢复动作与详情的持久状态"]
related: ["button"]
exports: ["FeedbackNotice"]
---

# FeedbackNotice 带恢复动作与详情的持久状态

## 何时使用

`R-FEEDBACKNOTICE-001` 带恢复动作与详情的持久状态。沿现有生产用途，不新增业务入口。

## 组成

本合同覆盖FeedbackNotice；完整Props从同目录生成TS API读取。

## 状态

引用 [R-UI-COMMON-005](../../../README.md#共同合同)。

## 行为

引用 [R-UI-COMMON-014](../../../README.md#共同合同)。

## 内容

引用 [R-UI-COMMON-006](../../../README.md#共同合同)。

## 可访问性

引用 [R-UI-COMMON-007](../../../README.md#共同合同)。

## 示例

[组件目录与独立实例](../../../../../renderer/design-system.html?ui-library#component-feedback-notice)消费同一包实现。真实服务、持久化和桌面生命周期由原专项验证。

## 禁用

`R-FEEDBACK-005` 反馈没有禁用状态。所属动作不可用时，说明原因；提示消失后，原任务/表单仍保留当前输入和必要恢复信息。 **检查：**`clients/gui/packages/ui-web/src/testing/primitives.browser.test.tsx`
