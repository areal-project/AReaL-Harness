---
id: progress
title: Progress
summary: 展示可量化任务的完成度。
status: stable
entry: index
layer: core
category: control
aliases: ["进度条"]
related: ["button"]
exports: ["Progress"]
---

# Progress 进度条

## 何时使用

展示可量化任务的完成度。

## 交互与可访问性

提供可访问名称和实际 value。进度未知时使用 null，完成和失败由业务结果决定。

## 示例

```tsx
<Progress aria-label="上传进度" value={40} />
```
