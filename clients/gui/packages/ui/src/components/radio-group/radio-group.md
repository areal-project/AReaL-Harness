---
id: radio-group
title: RadioGroup
summary: 在一组可见的互斥选项中选择一项。
status: stable
entry: index
layer: core
category: control
aliases: ["单选组"]
related: ["button"]
exports: ["RadioGroup", "Radio"]
---

# RadioGroup 单选组

## 何时使用

在一组可见的互斥选项中选择一项。

## 交互与可访问性

组通过 value 或 defaultValue 管理选择，Radio 提供唯一值和名称。使用方向键移动，禁用项不可选。

## 示例

```tsx
<RadioGroup aria-label="权限" defaultValue="read"><Radio value="read">只读</Radio><Radio value="write">编辑</Radio></RadioGroup>
```
