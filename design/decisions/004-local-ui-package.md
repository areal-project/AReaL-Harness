# D-004 本地 UI 包与可运行产出链

## 选择与代价

`@areal/ui-tokens` 生成基础值、调色板与 NSH 投影，`@areal/ui-contracts` 提供平台无关语义与文案合同，`@areal/ui-web` 提供 React 原语和预编译样式。三者可在仓库外用 tarball 组合验证。`@areal/harness-ui` 依赖工作区补丁，承接领域组合与代码、差异查看器。仓库没有 registry 发布或公共 semver 承诺。

`R-DECISION-011` renderer 直接导入对应包，仅在宿主注入翻译、偏好与业务动作。独立宿主直接导入 `styles.css`，组件类可覆盖元素重置。Tailwind 宿主将样式放入 `areal` 层，后续工具类可覆盖组件默认值。

## 四层对应

| 层 | 当前所有者与产物 |
| --- | --- |
| 分发与消费 | 包导出 JavaScript、声明类型、CSS、组件索引、llms 和 Agent 指南；原设计站提供合同、生成 API、独立包示例与组合预览 |
| 守卫 | 生成漂移、基础对比度、静态依赖方向、导出/文档状态对应、类型与既有设计审计，以及独立示例和组合浏览器专项 |

`R-DECISION-015` 后续对话预览按用户授权增加实验 conversation 层：ActivityGroup、ImageDisclosure 和 TaskContext（Section/Item/Sources）复用基础控件，基础层不能反向导入它。其基本外观放在单独conversation.css，最初由设计预览消费，现按用户确认接入生产对话。包内合同/类型/组件与 Agent 索引沿原生成链；场景数据、原资源阅读器、窄窗导航与焦点归宿主。生产接线沿TurnExecution、ToolEvent、ConversationStatusCard与原AgentsPane/AgentConversationPane，AgentHistoryPane只组合列表和历史导航；Core/Runtime权威不迁入包。源码消费不表示全部领域组合迁移、实验API稳定性提升或安装包接受。

## 使用与重审

从 [包指南](../../clients/gui/packages/ui-web/README.md)和 [Agent 入口](../../clients/gui/packages/ui-web/README.md)进入；站点入口为 [UI 包与架构](../../clients/gui/renderer/design-system.html?ui-library)。日常修改先更新所属源，显式 generate 后 build/check，再验证受影响组合。
