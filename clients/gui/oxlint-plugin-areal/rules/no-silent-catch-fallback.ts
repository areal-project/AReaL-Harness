import { defineRule, type ESTree } from "@oxlint/plugins";
import { relative } from "node:path";

// 仅冻结原文件的存量次数，清理时同步下调。
const baseline = new Map<string, number>([
  ["app/src/core/bug-reports.cjs", 3],
  ["app/src/core/bundle-guard.ts", 1],
  ["app/src/core/file-open.cjs", 1],
  ["app/src/core/host-prerequisites.cjs", 2],
  ["app/src/core/main.cjs", 4],
  ["app/src/core/native-host-transport.ts", 1],
  ["app/src/core/preload.cjs", 1],
  ["app/src/core/quit-coordinator.ts", 1],
  ["app/src/core/service-client.cjs", 6],
  ["app/src/core/snapshots/DesktopSnapShots.ts", 4],
  ["app/src/core/snapshots/SnapShotAccessibility.ts", 4],
  ["app/src/core/snapshots/SnapShotAccessibilityWorker.ts", 1],
  ["app/src/core/snapshots/SnapShotTransition.ts", 4],
  ["app/src/update/package-users.cjs", 1],
  ["packages/browser-automation/src/features/annotation.ts", 5],
  ["packages/browser-automation/src/features/nativeSave.ts", 4],
  ["packages/browser-automation/src/features/transfer.ts", 8],
  ["packages/browser-automation/src/modeBAx.ts", 2],
  ["packages/browser-automation/src/modeBBroker.ts", 2],
  ["packages/browser-automation/src/modeBCapture.ts", 3],
  ["packages/browser-automation/src/modeBCommands.ts", 3],
  ["packages/browser-automation/src/modeBDesktop.ts", 3],
  ["packages/browser-automation/src/modeBPolicy.ts", 1],
  ["packages/browser-automation/src/modeBSidecar.ts", 3],
  ["packages/browser-automation/src/modeBTransferState.ts", 2],
  ["packages/browser-automation/src/modeBWorker.ts", 1],
  ["packages/browser-data/src/chromeLocalStorageManager.ts", 1],
  ["packages/chatgpt-provider/core.js", 1],
  ["packages/chatgpt-provider/errors.js", 1],
  ["packages/chatgpt-provider/openai.js", 2],
  ["packages/client/src/browser.ts", 2],
  ["packages/client/src/index.ts", 15],
  ["packages/client/src/node/host-client.ts", 1],
  ["packages/client/src/watched-sessions.ts", 5],
  ["packages/client/src/websocket.ts", 1],
  ["packages/remote-client/src/client-state.mjs", 1],
  ["packages/remote-client/src/connection.mjs", 1],
  ["packages/workbench/node/diagnostics.cjs", 3],
  ["packages/workspace-git/index.js", 1],
  ["packages/workspace-git/worktrees.js", 2],
  ["renderer/remote-web/browser-state.mjs", 1],
  ["renderer/remote-web/main.js", 1],
  ["renderer/src/BugReportDialog.tsx", 1],
  ["renderer/src/ComposerAttachments.tsx", 1],
  ["renderer/src/ConversationHistory.tsx", 4],
  ["renderer/src/Goal.tsx", 1],
  ["renderer/src/HostBrowserPanel.tsx", 1],
  ["renderer/src/ModelTrajectoryPane.tsx", 1],
  ["renderer/src/ProjectlessDraft.tsx", 1],
  ["renderer/src/SlashCommandPlugin.tsx", 1],
  ["renderer/src/StandaloneTrajectory.tsx", 1],
  ["renderer/src/UserFeedback.tsx", 1],
  ["renderer/src/WorkspacePreparationStatus.tsx", 1],
  ["renderer/src/app-shell/useBrowserWorkspace.ts", 1],
  ["renderer/src/desktop-services.ts", 1],
  ["renderer/src/desktop-session-cache.ts", 1],
  ["renderer/src/host-browser-preview.ts", 1],
  ["renderer/src/host-browser/useBrowserPrefetch.ts", 1],
  ["renderer/src/host-services.ts", 3],
  ["renderer/src/host-workbench.ts", 2],
  ["renderer/src/messages/useOlderHistory.ts", 1],
  ["renderer/src/messages/useReadingLayout.ts", 3],
  ["renderer/src/messages/useReadingPosition.ts", 6],
  ["renderer/src/remote/RemoteWorkbench.tsx", 1],
  ["renderer/src/resilience/feedbackLinks.ts", 1],
  ["renderer/src/sidebarDrag.tsx", 1],
  ["renderer/src/snapshots/SnapShotCoordinator.tsx", 2],
  ["renderer/src/snapshots/animation.ts", 2],
  ["renderer/src/snapshots/shortcut.tsx", 1],
  ["renderer/src/snapshots/sound.ts", 1],
  ["renderer/src/state/useBotsRailStatus.ts", 2],
  ["renderer/src/state/useConversationObservation.ts", 2],
  ["renderer/src/state/useRecoveryNotices.ts", 1],
  ["renderer/src/state/useSessionNavigation.ts", 6],
  ["renderer/src/state/useSideConversations.ts", 1],
  ["renderer/src/state/useStartupPresentation.ts", 1],
  ["renderer/src/task-center/useTaskDetails.ts", 2],
  ["renderer/src/terminal/TerminalPane.tsx", 1],
  ["renderer/src/terminal/TerminalSession.tsx", 2],
  ["renderer/src/terminal/coreTerminalService.ts", 1],
  ["renderer/src/useComposerPrediction.ts", 1],
  ["renderer/src/views/ConversationWorkspace.tsx", 1],
  ["renderer/src/views/RecoveryNotices.tsx", 1],
  ["renderer/src/views/SidebarScope.tsx", 1],
  ["renderer/src/views/StartupScreen.tsx", 1],
]);

function silent(node: ESTree.Node | null): boolean {
  if (!node) return true;
  switch (node.type) {
    case "BlockStatement":
      return (
        node.body.length === 0 ||
        (node.body.length === 1 &&
          node.body[0].type === "ReturnStatement" &&
          silent(node.body[0].argument))
      );
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSTypeAssertion":
      return silent(node.expression);
    case "Literal":
      return node.value === null || node.value === false || node.value === "";
    case "Identifier":
      return node.name === "undefined";
    case "ArrayExpression":
      return node.elements.length === 0;
    case "ObjectExpression":
      return node.properties.length === 0;
    case "UnaryExpression":
      return node.operator === "void";
    case "TemplateLiteral":
      return (
        node.expressions.length === 0 &&
        node.quasis.length === 1 &&
        node.quasis[0].value.cooked === ""
      );
    default:
      return false;
  }
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require diagnostics or propagation for caught errors and rejected promises.",
    },
  },
  create(context) {
    const file = relative(context.cwd, context.filename).replaceAll("\\", "/");
    if (/(^|\/)(__tests__|tests?|fixtures|test-fixtures|scripts)\/|\.(test|spec)\./u.test(file))
      return {};
    let remaining = baseline.get(file) ?? 0;
    return {
      CatchClause(node) {
        // 先覆盖已清理的设置、定时任务和更新路径，避免为其他模块新增存量豁免。
        if (
          /^(?:renderer\/src\/(?:settings\/|(?:ScheduledTasks|ScheduledTaskEditDialog|UpdateIndicator)\.tsx$)|app\/src\/update\/controller\.cjs$)/u.test(
            file,
          ) &&
          silent(node.body)
        )
          context.report({
            node,
            message:
              "Do not silently ignore an exception. Propagate the error or record structured diagnostics.",
          });
      },
      CallExpression(node) {
        const {
          callee,
          arguments: [handler],
        } = node;
        if (callee.type !== "MemberExpression") return;
        const key =
          callee.computed && callee.property.type === "Literal"
            ? callee.property.value
            : !callee.computed && callee.property.type === "Identifier"
              ? callee.property.name
              : null;
        if (
          key !== "catch" ||
          !handler ||
          (handler.type !== "ArrowFunctionExpression" && handler.type !== "FunctionExpression") ||
          !silent(handler.body)
        )
          return;
        if (remaining-- > 0) return;
        context.report({
          node: handler,
          message:
            "Do not silently convert a rejection to null, [], or another empty fallback. Propagate the error or record structured diagnostics. Include a reason and expiry date for any exception.",
        });
      },
      "Program:exit"(node) {
        if (!baseline.has(file) || remaining <= 0) return;
        const expected = (baseline.get(file) ?? 0) - remaining;
        context.report({
          node,
          message: `Baseline count for ${file} is too high. Tighten it to ${expected}.`,
        });
      },
    };
  },
});
