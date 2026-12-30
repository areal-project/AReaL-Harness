---
name: AReaL Harness
description: 安静的工程工作台
colors:
  primary: "#1a1c1f"
  primary-foreground: "#ffffff"
  background: "#ffffff"
  brand: "#3a83f7"
  dark-background: "#181818"
  dark-foreground: "#ffffff"
typography:
  body:
    fontFamily: '-apple-system, system-ui, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Noto Sans CJK SC", sans-serif'
    fontSize: "var(--text-ui-base)"
    fontWeight: 400
  title:
    fontSize: "var(--text-page-title)"
  label:
    fontSize: "var(--text-ui-caption)"
rounded:
  button: "8px"
  control: "10px"
  panel: "12px"
  dialog: "16px"
  composer: "18px"
  overlay: "20px"
spacing:
  inline: "8px"
  field: "16px"
  section: "24px"
  panel: "16px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    rounded: "{rounded.button}"
    height: "var(--spacing-control)"
  input:
    rounded: "{rounded.control}"
    height: "var(--spacing-control)"
---

# Design System: AReaL Harness

## Overview

**Creative North Star: "安静的工程工作台"**

界面为持续工作提供稳定、清晰的秩序，让任务内容和执行事实占据注意力。导航、输入与辅助面板保持紧凑一致；通过留白、表面色差和必要的浮层阴影表达关系，避免装饰干扰阅读。

控件精确、克制、紧凑。普通内容保持常规字重，选中、悬停和键盘焦点各自清楚表达。Codex App 是已确认的桌面视觉与交互参考，品牌与资产沿用本项目。

**Key Characteristics:**
- 中性色主导，强调色承担链接与焦点角色。
- 系统字体、常规字重，操作字号与阅读字号分别响应偏好。
- 导航、主内容、辅助面板分工明确；以内容关系组织密度。
- 表面色差与留白分组，阴影表达浮层结构。

本文件是 **人唯一需要感知与维护的设计系统宪法**（视觉北极星、语义角色与品味纠偏记录）。人机协作分工如下：

- **人只关注两处入口**：本文件（审美意图与 Taste Log）与 `@areal/ui-web` 组件契约（[包说明](clients/gui/packages/ui-web/README.md) + `pnpm --dir clients/gui verify:design` 确定性门禁）。历史 `design/` 与 `clients/gui/design-system/` 散文仅作存量归档参考，**不再新增无机器检查的纸面规则**。
- **已沉淀的设计系统全部代码化**：唯一数值源只在 [tokens.json](packages/ui-tokens/tokens.json)，复用件只在 `@areal/ui-web`（[组件目录](clients/gui/packages/ui-web/README.md)），上层 UI 零魔法值与禁穿透由 `pnpm --dir clients/gui verify:design` 确定性 Lint 守门。
- **实时现状永不手写**：随时运行 `pnpm --dir clients/gui run design:health` 查看所有生效 Lint 规则、当前存量债与组件毕业进度。

frontmatter 是默认主题的提取快照，供设计工具读取；实现优先使用语义变量和现有组件，不能从本文件复制字面量建立第二套主题。

本地 `.impeccable/design.json` 提供设计面板的组件视觉摘录，依赖宿主加载生产 CSS 变量，不替代 React 组件及其行为合同。其色阶为面板展示插值，不是新增的生产调色板。

## Colors

默认配色以纸白、石墨和焦点蓝描述；这些名称辅助理解，不替换生产 Token 名称。暗色主题及用户调色板由同一语义角色映射。

### Primary

石墨对应默认正文与中性主动作，主动作配对使用 `--color-primary` 和 `--color-primary-foreground`。焦点蓝对应 `--color-brand`，用于链接与键盘焦点；它不是默认主按钮的填充色。

### Neutral

纸白是默认阅读表面。页面、导航、输入、卡片与浮层按自己的语义角色取值；即使当前颜色相同，也保留各自用途。暗色表面与文字见 frontmatter 的暗色快照，完整派生值见[生成主题](packages/ui-tokens/src/generated/themes.css)。

成功、警告、错误、待确认与已结算采用已有状态角色，并同时提供文字或图标。设置说明、禁用状态与已结算元信息不能相互借用颜色。

## Typography

系统无衬线承担界面与默认正文；代码、路径和标识使用 `--font-mono`，完整字体回退见[Token 速查](packages/ui-tokens/src/generated/tokens.md)。不宣称识别或复刻 Codex 的专有字体。

页面标题使用 `--text-page-title`，区块标题使用 `--text-ui-xl`，正文使用 `--text-ui-base`，按钮与紧凑标签使用 `--text-ui-caption`。对话正文、活动行、子代理与过程状态共用 `--text-conversation`、`--conversation-line`、`--conversation-gap`，层级通过颜色与图标表达。

基础界面字号与默认内容字号均为 `14px`（以 [applicationSettings.ts](clients/gui/renderer/src/settings/applicationSettings.ts) 与 `tokens.json` 为唯一真相，并随用户设置动态缩放）。普通任务标题和正文使用常规字重，强调遵循所属组件合同。

## Layout

工作台保留导航、主内容与辅助面板的既有所有者。消息列与 Composer 共用 `--reading-width`（基础上限 768px），嵌入式会话遵循宿主宽度。同行、字段、分区和面板间距使用 frontmatter 对应的语义角色。

每个页面保留一个主纵向滚动拥有者；代码、日志和文件阅读区域可有有界独立滚动。窄窗口下按组重排，设置控件可以落到说明下方，长标签自然换行；不通过缩小正文或裁掉动作解决空间不足。组件局部断点与宽度继续由组件维护，不提炼未经证实的全局断点。

## Elevation & Depth

以表面色差、留白和必要边界建立分组。菜单、浮层、Composer 与对话框分别使用 `--shadow-menu`、`--shadow-overlay`、`--shadow-composer`、`--shadow-dialog`；阴影表达结构，不给每段文字增加独立卡片。半透明导航和原生材料需要在实际背景下独立核对，静态颜色不能证明最终合成效果。

## Shapes

圆角按按钮、控件、面板、对话框、Composer 和大浮层的角色选择，值见 frontmatter。导航与内嵌块沿用各自的 `--radius-navigation` 和 `--radius-inset`。胶囊只用于已有的发送动作、标签和计数等对应模式；具体组件的局部几何以其实现为准。

## Components

- **按钮**：复用 [Button](clients/gui/packages/ui-web/src/components/button/button.md) 的 default、secondary、outline、ghost 与语义动作变体；size 控制密度。默认按钮使用中性主动作配色，hover 改变表面，键盘焦点使用独立 ring，禁用与无效状态保留真实语义。
- **输入框**：复用 [Input](clients/gui/packages/ui-web/src/components/input/input.md)，默认边界、hover 边界、聚焦背景与错误状态分别表达。宿主提供 label、值与校验结果；不能仅靠 placeholder 命名字段。
- **卡片**：复用 [Card](clients/gui/packages/ui-web/src/components/card/card.md) 表达功能分组。内部留白和标题层级采用现有尺寸变体，不将每条过程信息卡片化。
- **导航**：复用 [SettingsNavigation](clients/gui/packages/harness-ui/src/workbench/settings-navigation/settings-navigation.tsx) 等工作台组合。选中表面、hover 与焦点分别表达，保留当前页语义和宿主导航控制。
- **对话与 Composer**：沿用[对话信息流合同](clients/gui/design-system/patterns.md#对话信息流)；过程与正文维持共同阅读节奏，详情进入现有详情面板或明确的文字展开入口。

即时、常规与较长过渡分别使用 `--motion-fast`、`--motion-normal`、`--motion-slow`，配合公共 easing 和 reduced motion 接线。Button 只过渡颜色，避免 `transition-all` 引发尺寸与滚动样式动画。

## Do's and Don'ts

### Do:
- Do 按用途引用生产 Token，复用现有组件及其 size / variant。
- Do 分别检查明暗主题、用户字号、窄窗口与键盘焦点。
- Do 保留操作字号与阅读字号的独立偏好。
- Do 用状态文字和图标补充颜色表达，并依据真实执行结果呈现反馈。
- Do 每个页面只聚焦 1 个核心任务、单屏主按钮 ≤ 1，动工前补齐 5 种基础状态（Empty / Loading / Error / Overflow / Pending）。
- Do 对可逆操作采用“直接执行 + 撤销（Undo）”，仅对不可逆高危操作使用阻断确认弹窗。

### Don't:
- Don't 从本文件复制色值、字号或圆角到页面，建立平行主题。
- Don't 用缩字、禁用透明度或内容裁切掩盖可读性与布局问题。
- Don't 给每段文字增加卡片、重阴影或装饰渐变。
- Don't 在弹窗或危险操作上写孤立的“确定 / 取消”，也不要在空状态只写“暂无数据”。

## UX Writing 铁律

1. **动作写“动词 + 具体结果”**：确认与危险弹窗禁止使用孤立的“确定 / 取消 / 提交”，改写为具体后果（如“放弃修改 / 继续编辑”“移除工作树 / 保留”）。
2. **零内部黑话**：用户可见文案严禁暴露 `Core`、`Host`、`Store`、`revision`、`generation`、`回执`、`快照`、`受理`、`实例`、`核对` 或原始异常堆栈，全部译为用户目标语言。
3. **报错三段式**：每个面向用户的错误必须说清“发生了什么 + 数据是否安全 + 下一步怎么修”，语气平和不指责用户；技术细节仅收入可展开详情。
4. **空状态必须有引导**：禁止干瘪的“暂无数据 / 暂无内容”，必须说明这里承载什么，并提供 1 个明确的第一步主动作。
5. **去客套 + 统一词典**：删除“亲爱的 / 温馨提示 / 为了便于 / 您可以”等废话，普通说明压在 30 汉字内；同一概念全站只用一个标准词（见 [术语词典](design/content/terminology.md) 与 `terms-lint.mjs`）。

## Taste Log（品味纠偏对）

> 每次通过 Prompt 纠正了 Agent 的审美或交互细节，记成一条 `Before → After + 为什么`；能写成 Lint 的同时转进确定性检查，写不成 Lint 的留在这里作为持久品味记忆。

| 场景 | Before（不要这样） | After（要这样） | 为什么 |
| --- | --- | --- | --- |
| 空状态与授权页 | 贴左上角堆叠或满屏铺开，缺少视觉重心 | 居中紧凑卡片、留出呼吸感、只放一个主动作 | 安静克制，让用户第一眼聚焦核心动作 |
| 移动端 / 窄屏主按钮 | 无脑 `width: 100%` 撑满整行形成重色块 | 保持自然宽度或紧凑对齐，不挤占说明文字 | 维持工具感与呼吸感，避免营销落地页气息 |
| 悬停与展开动效 | 各处手写 `150ms` / `200ms` / `transition: all` | 高频悬停统一 `--motion-fast`（100ms），弹窗/Toast 对称退场，全局响应 reduced-motion | 手感一致、利落不拖沓 |
| 用户可见文案 | 暴露 `Core`、`Host`、`回执`、`快照`、`核对` 或原始堆栈 | 全部转为面向用户的自然语言与可操作建议 | 界面诚实度优先，不让用户理解后端实现词汇 |
| Tooltip 与原生控件 | 在页面里手写 `<button>` 或原生 `title="..."` | 复用 `@areal/ui-web` 组件与 `TitleTooltip` | 保证键盘、焦点、主题与延时分组行为全站统一 |
| 显而易见的交互提示（AI slop） | 在对话流表格或滚动容器下追加“横向滚动查看其余列”“滚动查看更多”等教用户怎么滑动的文字提示 | 仅靠边缘阴影与原生/虚拟滚动条本身表达可滚动，不额外渲染冗余提示文字 | 属于典型 AI slop，视觉噪音大且打断阅读（由 `ui-honesty-lint.mjs` 拦截） |
| 模态弹窗与确认框宽度 | 裸用 `DialogContent` 或 `ConfirmDialog` 无默认最大宽度，在桌面宽窗里拉成横跨全屏的长条 | `DialogContent` 默认内置受控宽度上限与视口留白，`ConfirmDialog` 锁定 `size="sm"`，大内容按 `md`/`lg` 显式升级 | 避免遗漏尺寸属性导致弹窗失衡，保证所有确认与表单弹窗默认紧凑克制 |
| 侧栏与分组列表右侧计数 | 把顶部汇总行放在滚动容器外（被经典滚动条错开），且局部列表行套用大内边距胶囊推偏数字 | 同列所有带计数的行共用同一滚动容器与右内边距，使用 `tabular-nums` 等宽右对齐数字 | 保证“待办汇总 / 分组头 / 列表行”右侧数字严格落在同一垂直轴线上，无锯齿错位 |
| 平权多选一问答卡 | 把 3～4 个长中文选项硬塞进单行胶囊并给第 1 项套 `default` 实心主按钮，或绕开 `DecisionCard` / `QuestionCard` 另拼卡片 | 收敛到 `DecisionCard` / `QuestionCard` 纵向编号列表，统一 `--reading-width-compact` 宽度，所有未选选项平权展示 | 消除“默认已选中第一项”的视觉误导，避免中文长选项横排撑宽卡片（由 `ui-audit-probe.mjs` 拦截） |
| 卡片内次要 `ghost` 按钮 | 在 `flex-column` 卡片中裸放默认 `align="center"` 的 `ghost` 按钮，被拉伸拉宽成漂浮在卡片正中央的无边框文字；或与选项中的“其他”重复 | 统一收进 `DecisionCard` 的 `footer` 行左右分置；选项列表已含“其他 / 自定义”入口时不再重复渲染独立自定义按钮 | 保持底部动作层级明确且可辨识，杜绝空白中央悬空文字与重复入口（由 `ui-audit-probe.mjs` 拦截） |
- Don't 使用左侧三角作为展开入口；沿用详情入口或带可访问语义的展开文字按钮。
