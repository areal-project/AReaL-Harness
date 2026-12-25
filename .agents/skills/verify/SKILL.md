---
name: verify
description: 按 AReaL Harness 改动路径选择源码检查、隔离真机旅程和提交门禁，核对用户结果与权威回执。用于开发验收和发审前自查。
---

# 分层验证

从仓库根目录运行。按实际改动合并下列检查，纯文档改动直接走提交门禁。
先用能复现原行为的最低层测试，再核对同一状态路径的相邻行为。参见[测试指南](../../../docs/development/testing.md)。
本机有 `.agents/scripts/with-ci-env.sh` 时可用它包装命令。干净检出按[环境说明](../verify-areal-harness/SKILL.md)准备工具链。

## 隔离真实运行环境

禁止对真实 `~/.areal` 或 `~/Library/Application Support/AReaL Harness GUI` 运行验证、链接或回写。
按需用 `make build` 和 `make gui-build` 更新当前源码的二进制和界面。不要附着已有用户实例。
共享桌面优先选 `web` 或 `host`，两者不拉起 Electron。原生窗口选 `desktop`，先协调前台占用。
使用唯一短名称和独立证据目录。验证器在 `0700` 临时根目录下隔离 `AREAL_CORE_HOME`、`AREAL_CORE_USER_HOME`、`AREAL_HARNESS_HOME`、`AREAL_HARNESS_SERVICE_HOME` 和 `AREAL_GUI_USER_DATA`，默认启动本地 SSE 模型。
需要真实 macOS 钥匙串的测试须获明确授权，再为该测试单独设置 `AREAL_TEST_HOST_KEYCHAIN=1`。可能需人确认系统弹窗。目录隔离不能隔离钥匙串。

```sh
runner=.agents/skills/verify-areal-harness/scripts/verify-env.mjs
id="check-$$-$(date +%s)"
evidence=$(mktemp -d /tmp/areal-evidence.XXXXXX)
node "$runner" launch --mode web --name "$id" --evidence "$evidence"
session="/tmp/areal-v-$id/session.json"
node "$runner" doctor --session "$session"
node "$runner" cli --session "$session" -- host status --json
```

确认 `sessionFile`、二进制、服务身份与代际吻合才开始操作。执行旅程后即使失败也运行 `node "$runner" cleanup --session "$session"`，核对退出和清理。启动中途失败时仅清理本次已确认归属的资源。

## Core 和协议

对 `core/`、`schemas/` 影响的每个 crate，从对应 `Cargo.toml` 取包名。以下以 `areal-engine` 为例。

```sh
crate=areal-engine
cargo test -p "$crate"
cargo clippy --locked -p "$crate" --all-targets -- -D warnings
```

协议变更另跑 `make desktop-schema-check`、`make host-protocol-fast`（含 `python3 scripts/generate-host-protocol.py --check`）和 `pnpm --dir clients/gui run contracts:check`。用原回执验证响应丢失和旧代迟到结果。

## GUI

```sh
pnpm --dir clients/gui run typecheck
pnpm --dir clients/gui run lint
pnpm --dir clients/gui run test:unit
pnpm --dir clients/gui run contracts:check
```

UI 或交互改动按上述隔离步骤启动真实窗口，核对操作前后截图、状态与回执。另按路径运行独立旅程，不能假定脚本会复用上面的会话。
共享网页用 `pnpm --dir clients/gui run test:web-journeys`，迁移用 `pnpm --dir clients/gui run test:e2e`，桌面退出用 `pnpm --dir clients/gui run test:host-quit`。分别核对普通退出后任务仍运行、显式停机后资源已释放。
已安装 `ux-verifier` 时可补做后台原生检查。先确认目标唯一且属于隔离窗口，脚本本身不创建隔离实例。

```sh
node "$(realpath .agents/skills/ux-verifier/scripts/oracles/native-smoke.mjs)" --app "<bundle-id-or-name>" --out "$evidence" --always-l3-fast --fail-on-error
```

## NSH

```sh
bash clients/nsh/verification/verify.sh rust-tests
bash clients/nsh/scripts/smoke.sh --require-nsh
node clients/nsh/scripts/dev-with-isolated-host.mjs --smoke-seconds=30
```

第三项为 Host 设置独立 `AREAL_HARNESS_HOME` 和 `AREAL_HARNESS_SERVICE_HOME`，通过 `0600` 的 `AREAL_NSH_TICKET_FILE` 传递票据。确认真实连接和业务结果，单看存活时间不能判通过。
仅 `surfaceV2` 变化时追加[模式 A](../../../docs/api/host.md#模式-a-独立管理页)，验证父连接断开后旧页面失效、重连绑定新文档，失败不能自动降级。

## CLI 和 TUI

`clients/cli/` 跑 `cargo test -p areal-cli`，`clients/tui/` 跑 `cargo test -p areal-tui`。交互改动先构建，再分别用 `node scripts/smoke.mjs` 或 `python3 scripts/tui-local-smoke.py` 验证真实入口。

## 提交门禁与报告

- 审阅完整 diff，运行 `git diff --check` 和 `make pre-review`。按路径核对 `check-public-hygiene`、`check-refs`、`python3 scripts/check-docs.py` 和 `gui-manifest-fast` 是否实际执行，缺少适用项时单独补跑对应脚本或 Make 目标。
- 仅在获准推送时由 Git 触发已安装的 `.githooks/pre-push`，禁止 `--no-verify`。空输入直接返回，不能证明推送检查通过。
- 记录提交、实际命令、退出码、通过数、截图路径、原请求回执、清理结果与 hook 触发情况。区分源码、安装包、服务、真机。保留首败及复验结果，标明未跑项及影响，证据中不得包含凭据或票据。
