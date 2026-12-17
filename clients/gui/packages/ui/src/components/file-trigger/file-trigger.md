---
id: file-trigger
title: FileTrigger
summary: 通过有明确名称的按钮打开原生文件选择器。
status: stable
entry: index
layer: core
category: control
aliases: ["文件选择"]
related: ["button"]
exports: ["FileTrigger"]
---

# FileTrigger 文件选择

## 何时使用

通过有明确名称的按钮打开原生文件选择器。

## 交互与可访问性

传入按钮文案或把 ref 交给已有的键盘可达入口。选择后在 onChange 读取文件，取消时保留已有附件。

## 示例

```tsx
<FileTrigger multiple onChange={selectFiles}>添加文件</FileTrigger>
```
