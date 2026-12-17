---
id: copy-button
title: CopyButton
summary: 复制一段已知文本，原位反馈结果。
status: stable
entry: index
layer: core
category: control
aliases: ["复制按钮"]
related: ["button"]
exports: ["CopyButton"]
---

# CopyButton 复制按钮

## 何时使用

复制一段已知文本，原位反馈结果。

## 交互与可访问性

通过 labels 提供操作、成功与失败文案。写入期间禁用，写入成功才显示已复制，失败可以重试。

## 示例

```tsx
<CopyButton text={path} labels={{copy:"复制路径",copied:"已复制",failed:"复制失败，重试"}} />
```
