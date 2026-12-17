---
id: number-input
title: NumberInput
summary: 编辑有上下限或步长的数值。
status: stable
entry: index
layer: core
category: control
aliases: ["数值输入"]
related: ["button"]
exports: ["NumberInput"]
---

# NumberInput 数值输入

## 何时使用

编辑有上下限或步长的数值。

## 交互与可访问性

value 和 defaultValue 接受数字，清空时 onValueChange 返回 null。把 ref 传给可编辑输入框，保留可见标签。

## 示例

```tsx
<NumberInput aria-label="并发数" min={1} defaultValue={2} />
```
