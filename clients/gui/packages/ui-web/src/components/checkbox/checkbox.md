---
id: checkbox
title: Checkbox
summary: 让用户独立勾选一个或多个选项。
status: stable
entry: index
layer: core
category: control
aliases: ["复选框"]
related: ["button"]
exports: ["Checkbox"]
---

# Checkbox 复选框

## 何时使用

让用户独立勾选一个或多个选项。

## 交互与可访问性

用 checked 或 defaultChecked 配合 onCheckedChange。用 label 包裹或提供可访问名称。部分选中时传 indeterminate。短文本多选项可传 chipLabel，将整个标签作为焦点与点击目标。

## 示例

```tsx
<Checkbox aria-label="允许通知" defaultChecked />
```
