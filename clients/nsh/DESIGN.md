# AReaL Harness NSH Design System (`DESIGN.md`)

本文件定义 `clients/nsh`（macOS 原生桌面客户端，钉定 `longbridge/nsh @ 0.11.1`）的视觉与交互设计规范，将 AReaL 共享令牌（[tokens.json](../../packages/ui-tokens/tokens.json) → [tokens.ts](ui-kit/tokens.ts) → [desktopTokens.ts](ui-kit/desktopTokens.ts) → [theme.json](theme.json)）映射到 NSH 原生组件原语（[design.ts](ui-kit/design.ts)、[SurfacePrimitives.tsx](ui-kit/SurfacePrimitives.tsx)、[Workbench.tsx](ui-kit/Workbench.tsx)）。

视觉工艺对标 Codex Desktop：**清晰的阅读层级、克制的信息密度、低干扰的状态提示与原生 macOS 质感**。

---

## 1. 语义令牌映射（共享真源 → NSH 原生原语）

`ui-kit/tokens.ts` 与 `theme.json` 由 `clients/gui/scripts/sync-nsh-tokens.mjs` 从 `@areal/ui-tokens` 生成并由 CI 校验一致性；[desktopTokens.ts](ui-kit/desktopTokens.ts) 在共享令牌之上提供原生色阶、细线和阴影。NSH 专属的 macOS 材质、滚动边缘渐隐、断点与 Markdown 排版常量集中在 [design.ts](ui-kit/design.ts)。

[nsh.json](nsh.json) 的 `theme` 指向生成的 shadcn `cssVars`。主窗口和设置子窗口共用同一套语义类。侧栏普通行与选中行分别使用 `hover:bg-nav-hover`、`hover:bg-nav-selected-hover`，Swarm 摘要用 `bg-surface hover:bg-muted` 和键盘焦点边框。悬停由原生状态切换，移出恢复底色，不改变几何或添加动画。

`npm --prefix clients/nsh run lint` 运行 Oxlint 及 [存量检查](verification/style.mjs)。非测试 TS/TSX 按 JSX 的 `style={…}`、其中直接赋值的布局数字和同元素 `class` / `classList` 与 `style` 并用次数计数。超过[上限](verification/style-budget.json)立即失败；减少时默认仅告警提示，由周期任务用 `--write-ratchet` 统一收紧（`--strict-ratchet` 用于严格校验）。颜色只在共享与桌面令牌中定义，设置控件的 [indicatorTokens.json](components/settings-kit/indicatorTokens.json) 单独维护开关与分段器配色。

### 1.1 表面与语义色（Light / Dark 对等）

| 语义角色 | Light | Dark | NSH 落点与约束 |
| --- | --- | --- | --- |
| 画布背景 (`bg`) | `#ffffff` | `#141416` | 主对话阅读区与助手消息承载面（助手消息直接落在画布上，避免卡片套卡片） |
| 侧栏基础面 (`sidebarBg`) | `#f5f5f7` | `#1c1c1f` | 与 `backdrop: "sidebar"` 搭配使用；亮暗主题叠加半透明材质着色 (`sidebarSurfaceTint`) 保持高对比可读性 |
| 次级控制面 (`surface`) | `#f8f8f8` | `#1f1f23` | 顶部标题栏、搜索条、输入区外层容器 |
| 抬升交互面 (`surfaceElevated`) | `#f8f8fa` | `#242428` | 输入框、次级按钮、代码块底色、低干扰通知卡 |
| 细分隔线 (`border` / `borderStrong`) | `#ededee` / `#e4e4e5` | `#2b2b30` / `#38383f` | 1pt 分栏线与控件描边，避免粗黑框线 |
| 主/次文字 (`text` / `muted`) | `#1a1c1f` / `#535557` | `#f5f5f7` / `#b9b9c0` | 正文与元信息分层，亮暗模式均满足高对比度 |
| 主权重强调 (`accent` / `accentText`) | `#1a1c1f` / `#ffffff` | `#ffffff` / `#141416` | 单屏仅允许 1 个主权重按钮（如 `Send`） |
| 用户消息底色 (`userBubble` / `userBorder`) | `#e8f1ff` / `#d6e4fa` | `#20447a` / `#2b3e5c` | 柔和区分用户提问与助手长文回复 |
| 状态色 (`warningText` / `successText`) | `#b45309` / `#1e813c` | `#ff8a30` / `#46bf72` | 仅用于冷静内联状态与状态胶囊，禁止高饱和告警横幅 |
| 查找高亮 (`searchMatch` / `currentSearchMatch`) | `rgba(245,158,11,0.26)` / `rgba(245,158,11,0.58)` | `rgba(251,191,36,0.28)` / `rgba(251,191,36,0.62)` | 传入 `<TextView searchMatches currentSearchMatch>` 原生绘制，不破坏 Markdown 与选区 |

### 1.2 间距、圆角与字阶

| 维度 | 令牌 | 值 (pt) | 用途 |
| --- | --- | ---: | --- |
| 间距 | `xs / sm / md / lg / xl` | `4 / 8 / 12 / 16 / 24` | 同组控件 `4–8pt`，区段内边距 `12–16pt`，消息纵向留白 `12–14pt` |
| 圆角 | `sm / md / lg` | `10 / 12 / 16` | 按钮/胶囊 `10pt`，消息/输入卡/代码块 `12pt` |
| 字阶 | `title / subtitle / body / meta / micro` | `18 / 16 / 14 / 12 / 11` | 窗口/线程标题 `16–18pt`，正文 `14pt`，工具栏与元信息 `12pt`，角色与小标签 `11pt` |
| 阅读宽度 | `readingMaxWidth` | `768` | 与 `@areal/ui-tokens` `reading-width` 对齐，宽屏下保持舒适阅读行宽 |

---

## 2. macOS 原生材质与滚动渐隐

### 2.1 侧栏毛玻璃 (`backdrop: "sidebar"`)

- 窗口层：主 `<Window>` 声明 `backdrop="sidebar"`（由 `nsh-platform-macos` 映射至 `NSVisualEffectMaterial::Sidebar`）。
- 侧栏层：`sidebar.root` 附加 `macos={{ backdrop: SIDEBAR_BACKDROP }}`（`material: "sidebar"`、`blending: "behindWindow"`、`state: "followsWindowActiveState"`），并叠加高可读语义着色 `sidebarSurfaceTint(scheme)`（Light `#f5f5f7f2` / Dark `#252527f2`），既在真实桌面窗口透出原生毛玻璃，又确保在离屏渲染与非激活窗口下维持清晰对比度。

### 2.2 滚动边缘渐隐 (`EDGE_FADE`)

- 使用 `nsh` 钉定版本 `0.11.1` 原生 `<List>` / `<Scroll>` 的 `fadingEdgeLength` 属性，统一常量 `EDGE_FADE = { start: 18, end: 18 }`：
  - 主消息列表 `<List fadingEdgeLength={EDGE_FADE}>`：上下存在溢出内容时自然渐隐，到达顶/底端自动消退，不遮挡滚动条。
  - 侧栏会话列表 `<Scroll fadingEdgeLength={EDGE_FADE}>`：同样启用原生边缘渐隐，避免硬切截断感。

---

## 3. 响应式断点与代码防裁切

| 断点 | 逻辑尺寸 | 布局规则 |
| --- | --- | --- |
| 窄窗（Compact） | `840 × 720` | 默认侧栏 `220pt`（范围 `180–420pt`），主内容区保留 `>= 380pt`，消息区水平内边距 `12pt`；打开右侧 Inspector 且宽度 `< 840pt` 时自动收起侧栏保证对话区可用；代码块启用自动换行（`wrap: true`），杜绝长代码行右侧硬裁切。 |
| 宽窗（Wide） | `1440 × 900` | 侧栏 + 主对话区 + 可选右侧面板（Changes / Browser / Inspector）并行展示；窗口宽 `>= 1280pt` 时消息区水平内边距放宽至 `20pt`，消息阅读正文受 `readingMaxWidth: 768pt` 约束以保持舒适行宽，长代码块单行完整展示、超长行按容器宽度干净换行，零意外裁切。 |

---

## 4. 交互与状态纪律

### 4.1 冷静的低干扰提示（Calm Notice Discipline）

- **错误态**：采用低调内联提示条（原因 + 数据安全说明 + 下一步操作），不使用抢眼的红色全宽横幅。
- **剪贴板复制**：严格遵守“未确认写入成功绝不显示 `Copied`”。仅当 `Clipboard.writeText()` 返回 `"written"` 时短暂显示 `Copied`；返回 `"failed"`、未确认或抛错时展示冷静失败态（`Copy failed`）与内联说明。
- **通知去重与静默降级**：按 `(projectId, threadId, turnId, event)` 去重；若系统通知权限为 `"denied"` / `"unavailable"` 或不可用，静默降级不弹窗、不报错。

### 4.2 块级 + 字符阅读锚点

- 翻页加载更早消息（`Load earlier`）、流式增量更新或窗口缩放时，记录首可见行 `firstVisibleKey`、逻辑偏移 `offsetPt`、Markdown 块序号 `blockIndex`、块内 UTF-16 字符偏移 `charOffset`，以及测量指标 `{ logicalPt, physicalPx, dpr }`。
- 恢复后误差控制在 `<= 4px`（物理像素）；位于底部时保持自动贴底跟随，用户手动拖拽或向上滚动时立即让渡控制权并中止自动回滚。

### 4.3 保留 Markdown 的会话内查找 (`Cmd+F`)

- 查找栏始终明确标注搜索范围（未加载全量历史时显示 `"Searches loaded messages only"` 并提供 `"Load earlier"` 触发按钮）。
- 查找高亮通过 `<TextView searchMatches currentSearchMatch>` 原生渲染，**严禁**将 Markdown 拍平成纯 `<Text>` 破坏排版或原生文本选区。

### 4.4 无托盘与多窗焦点守卫

- V1 彻底移除 `Tray` 菜单栏图标与清理代码，仅保留标准 macOS 应用菜单与快捷键路由。
- 快捷键/菜单命令按 `key window + first responder + IME + windowGeneration` 分发；IME 组合输入期间屏蔽会打断选词的全局快捷键；所有异步回焦在执行前必须复验应用激活、非 IME 组合态以及原窗口/线程代次一致。

### 桌面会话切换与输入反馈

- 对话与输入卡共用居中的阅读列。轮次标记悬在左边距内，选中即时更新，滚动沿用消息列表的锚点和减少动态效果设置。标记不参与列宽计算。
- 输入栏和候选层沿用原生按下、悬停、焦点反馈。触发、筛选、Esc 关闭均不引入延时或缩放，候选单行省略，完整标题供辅助功能读取。
- 打开历史记录时保留同一会话的内容与控件，侧栏刷新不重建聊天视图。浏览器立即打开右侧面板，等待服务期间在面板内显示状态，禁止跨会话回弹。
- 冷启动时模型、推理强度与权限沿用原生菜单的选择、悬停与键盘反馈。发送准备、待确认和撤回状态在输入卡上方原位更新，取消与查回执沿用轻量按钮，不移动焦点，不引入额外动效。

### 设置与编辑器浮层交互

- 审批、模型与功能菜单原位展开，悬停和选中使用原生反馈。模型激活项目时保留用户当前浮层与草稿，收起后不随回执重开。
- 设置窗的 Esc 优先处理内部浮层与筛选，再关闭窗口并归还焦点。浏览器的暂不安装立即关闭面板。两者均无延迟或额外动效。
- 用量页切换指标和日期范围沿用原生分段控件的悬停、按下和选中反馈。图表随指针或触摸高亮当日并同步读数，移开恢复所选日期，键盘可用前后日按钮逐日查看。数据更新不播放额外动画。
- 模型设置沿用原生按钮的悬停、按下和键盘焦点反馈。模板选择沿用对话框的打开与关闭，筛选和批量勾选即时更新。密钥预览在隐藏、失焦或离开时立即清空，不做退场动画。默认模型和待应用状态以 Host 回执为准。
- 插件和技能卡片随可用列宽换行。分段、范围筛选与 MCP 服务选择使用原生悬停、按下和键盘焦点，选中底色与用量页一致。诊断就地切换，启用和连接状态随服务回执刷新，无额外动画。

### 工作台终端与文件浏览

- 终端标签沿用原生 Tabs 的方向键和选中指示器，减少动态效果时立即定位。切换只改变可见性，关闭单个标签才结束该终端。
- 文件树展开采用 Tree 原生 reveal，读文件期间在原位显示状态。树与只读代码区之间的分隔条跟随拖动，无额外过渡。
- 浏览器选取与代码复制沿用按钮悬停、按下和焦点反馈，回执在原位显示，不自动发送草稿。

## Swarm（macOS 桌面）

主任务是留在父会话跟进成员、回答问题和审查补丁。沿用右侧可调宽检查器、原生 Tabs 与 DiffView，收起后在输入区上方保留 34pt 摘要。只有待处理问题计数使用 warningText，成员状态用文字。按钮沿用工作台悬停、按压和禁用反馈，标签由原生选中态切换。展开、折叠及宽幅审查沿用分栏布局，切换会话、推送及减少动态效果模式均不增加位移动画。

### 对话内 Mermaid 图表

- 流式输出和排队时保留固定预览区，完成后原位显示等比缩略图。图表、代码与复制回执均沿用小号按钮的悬停、按下和键盘焦点反馈。语法错误就地展示可复制源码。
- 点击预览或用键盘激活展开按钮进入全窗浮层。拖移和缩放直接跟随输入，重置恢复居中适配，Esc 或关闭立即退出。主题切换沿用同一来源重新绘制，不增加过渡动画。

### 调用轨迹

- 在主窗检查当前会话时，工具栏和三行时间线固定，账本与详情独立滚动。窄栏优先保留内容和操作，详情占满窄栏，关闭后回到原记录。
- 工具栏、筛选菜单和详情标签沿用原生控件的悬停、按压、选中与键盘反馈。刷新使用按钮的加载状态，读取失败后停止轮询。
- 框选、缩放、平移和分栏拖动直接跟随指针，选中轨迹立即定位账本。折叠记录、思考和 JSON 节点时原位切换，避免滚动位置因动画漂移。计时每秒更新，不对时间线反复播放过渡。
