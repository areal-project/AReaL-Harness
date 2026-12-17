---
id: action-button
title: ActionButton
summary: 紧凑操作，沿用现有生产实现与交互。
status: stable
entry: index
layer: core
category: control
aliases: ["紧凑操作"]
related: ["button"]
exports: ["ActionButton"]
---

# ActionButton 紧凑操作

## 何时使用

设置与列表中的有名称动作。

## 组成

本合同覆盖同模块导出的整组组件：ActionButton。真实API读取生成的TypeScript声明。

## 行为

`R-ACTIONBUTTON-002` pending时保留文字、显示转动图标并禁止重复点击，不推断操作已完成。**检查：**`clients/gui/packages/ui-web/src/components/action-button/action-button.test.tsx`

## 内容

引用 [R-UI-COMMON-001](../../../README.md#共同合同)。

## 可访问性

引用 [R-UI-COMMON-002](../../../README.md#共同合同)。

## 规则

引用 [R-UI-COMMON-003](../../../README.md#共同合同)。

## 示例

[独立实例](../../../../../renderer/design-system.html?ui-library#component-action-button)直接使用[源码](./action-button.tsx)导出。参见[公共控件](../../../../../renderer/design-system.html#controls)。

## 键盘与焦点

`R-ACTIONBUTTON-007` 沿用 Button 的 Tab、Enter、空格和可见焦点。等待时保留原文字，不能只用动画说明正在执行哪个动作。 **检查：**`clients/gui/packages/ui-web/src/testing/primitives.browser.test.tsx`

## 禁用

`R-ACTIONBUTTON-008` `disabled` 或 `pending` 任一成立时，按钮均不可触发。未知结果由调用方保留核对入口，不能自动重新提交。 **检查：**`clients/gui/packages/ui-web/src/testing/primitives.browser.test.tsx`
