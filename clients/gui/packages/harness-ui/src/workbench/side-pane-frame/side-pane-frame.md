---
id: side-pane-frame
title: SidePaneFrame
summary: 面板框架、标题区、内容与辅助资源区。
status: stable
entry: compositions
layer: workbench
category: composition
aliases: ["面板框架、标题区、内容与辅助资源区"]
related: ["button"]
exports: ["SidePaneFrame"]
---

# SidePaneFrame 面板框架、标题区、内容与辅助资源区

## 何时使用

面板框架、标题区、内容与辅助资源区，沿现有生产用途。

## 组成

侧聊工具栏、浏览器选区、标注编辑与样式试验共享辅助面板。宿主负责坐标换算、草稿与发送。

BrowserNavigation 将历史与刷新控件编为一组，地址输入和批注保持独立。ReviewTree 约束评审树的滚动区域，行选择和键盘导航由调用方提供。

Frame、Header、Layout、Content、Auxiliary与Retained组合真实DOM；不引入多余布局盒。标签与资源生命周期由宿主提供。

## 状态

引用 [R-UI-COMMON-009](../../../../ui-web/README.md#共同合同)。

## 行为

引用 [R-UI-COMMON-010](../../../../ui-web/README.md#共同合同)。

## 内容

引用 [R-UI-COMMON-011](../../../../ui-web/README.md#共同合同)。

## 可访问性

引用 [R-UI-COMMON-012](../../../../ui-web/README.md#共同合同)。

## 规则

引用 [R-UI-COMMON-013](../../../../ui-web/README.md#共同合同)。

## 示例

[组件目录与可操作实例](../../../../../renderer/design-system.html?ui-library#component-side-pane-frame)。真实业务路径沿原生产专项验证。
