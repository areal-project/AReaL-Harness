---
id: workbench-shell
title: WorkbenchShell
summary: 工作台框架、页头、侧栏和面板宽度过渡。
status: stable
entry: compositions
layer: workbench
category: composition
aliases: ["工作台框架、页头、侧栏和面板宽度过渡"]
related: ["button"]
exports: ["WorkbenchShell", "WorkspaceHeader", "WorkSurface", "NavigationSidebar", "StartupSurface"]
---

# WorkbenchShell 工作台框架、页头、侧栏和面板宽度过渡

## 何时使用

启动与恢复共用 StartupSurface 的拖动区和内容列。启动状态、重试与退出仍由调用方控制。

工作台框架、页头、侧栏和面板宽度过渡，沿现有生产用途。

## 组成

应用入口提供视口、滚动条、更新进度和查找高亮。远程窗口单独加载连接布局，避免影响桌面背景。

本合同覆盖WorkbenchShell, WorkspaceHeader, WorkSurface, NavigationSidebar。API由同目录TS声明生成，复合组件共用一份合同。

## 状态

引用 [R-UI-COMMON-009](../../../../ui-web/README.md#共同合同)。

## 内容

引用 [R-UI-COMMON-011](../../../../ui-web/README.md#共同合同)。

## 可访问性

引用 [R-UI-COMMON-012](../../../../ui-web/README.md#共同合同)。

## 规则

引用 [R-UI-COMMON-013](../../../../ui-web/README.md#共同合同)。

## 示例

[组件目录与可操作实例](../../../../../renderer/design-system.html?ui-library#component-workbench-shell)。真实业务路径沿原生产专项验证。
