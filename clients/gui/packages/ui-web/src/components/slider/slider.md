---
id: slider
title: Slider
summary: 在有界区间内连续预览或按步长选择。
status: stable
entry: index
layer: core
category: control
aliases: ["滑块"]
related: ["button"]
exports: ["Slider"]
---

# Slider 滑块

## 何时使用

在有界区间内连续预览或按步长选择。

## 交互与可访问性

aria-label 命名滑块，aria-valuetext 解释档位。onValueChange 只更新预览，onValueCommitted 处理松手或键盘提交。

## 示例

```tsx
<Slider aria-label="对比度" defaultValue={50} />
```
