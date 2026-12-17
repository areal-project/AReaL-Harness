---
id: switch
title: Switch
summary: 布尔开关，沿用现有生产实现与交互。
status: stable
entry: index
layer: core
category: control
aliases: ["布尔开关"]
related: ["button"]
exports: ["Switch"]
---

# Switch 布尔开关

## 何时使用

二值设置。

## 组成

本合同覆盖同模块导出的整组组件：Switch。真实API读取生成的TypeScript声明。

## 内容

引用 [R-UI-COMMON-001](../../../README.md#共同合同)。

## 可访问性

引用 [R-UI-COMMON-002](../../../README.md#共同合同)。

## 规则

引用 [R-UI-COMMON-003](../../../README.md#共同合同)。

## 示例

[独立实例](../../../../../renderer/design-system.html?ui-library#component-switch)直接使用包导出，生产消费者继续沿原路径。

## 不适用

`R-SWITCH-005` 单向停止、清理或导入使用 [ActionButton](../action-button/action-button.md)。多个候选值使用 [Select](../select/select.md)。没有反向操作能力时不能画成开关。 **检查：**`clients/gui/packages/ui-web/src/testing/primitives.browser.test.tsx`

## 禁用

`R-SWITCH-007` 禁用时保留当前值且不能切换。调用方在所属区域说明不可操作的原因。 **检查：**`clients/gui/packages/ui-web/src/testing/primitives.browser.test.tsx`
