import { locate, type Group } from "../features/sidebar/index";
import type { Mutation } from "../features/sidebar/Sidebar";
import type { Target, WorkbenchHost } from "./contracts";

type Receipt = {
  admissionState: string;
  submissionUnknown?: boolean;
  threadId?: string;
  receipt?: { threadId?: string; result?: { threadId?: string } };
};
export function commands(
  host: WorkbenchHost,
  groups: () => Group[],
  select: (target: Target) => void,
  report: (message: string) => void,
) {
  let pending: { confirm: () => boolean; epoch: number } | undefined;
  let revision = 0;
  function settle(message = "") {
    pending = undefined;
    report(message);
  }
  function check() {
    if (pending && pending.epoch < revision && pending.confirm()) settle();
  }
  async function run(group: Group, change?: Mutation) {
    if (pending || !host.command) return;
    const { projectId, alias, serviceGeneration } = group.project;
    const row = change?.row;
    if (row && locate(groups(), row.target) !== row) return;
    const manage = change?.operation === "archive" || change?.operation === "unarchive";
    const method = !change ? "session.create" : manage ? "manage.command" : "library.command";
    const fields = change
      ? {
          sourceId: alias?.sourceId,
          threadId: change.row.summary.id,
          operation: change.operation,
          ...(change.operation === "pinThread" ? { pinned: !change.row.pinned } : {}),
          ...(change.operation === "orderSidebarThread" ? { before: change.before } : {}),
        }
      : {};
    const token = { confirm: (): boolean => false, epoch: revision };
    pending = token;
    report("Waiting for confirmation…");
    try {
      const result = await host.command<Receipt>(method, {
        projectId: change ? (alias?.projectId ?? projectId) : projectId,
        serviceGeneration,
        ...fields,
      });
      if (pending !== token) return;
      if (result.admissionState === "rejected") return settle("Request declined");
      if (result.admissionState !== "accepted" || result.submissionUnknown) {
        report("Outcome unknown · check before retrying");
        return;
      }
      const threadId =
        result.threadId ?? result.receipt?.threadId ?? result.receipt?.result?.threadId;
      token.confirm = () => {
        if (!change) {
          if (!threadId || !locate(groups(), { projectId, threadId })) return false;
          select({ projectId, threadId });
          return true;
        }
        const next = locate(groups(), change.row.target);
        if (!next) return false;
        if (manage) return next.archived === (change.operation === "archive");
        if (change.operation === "pinThread") return next.pinned !== change.row.pinned;
        const order =
          groups()
            .find((g) => g.project.projectId === projectId)
            ?.rows.filter((r) => r.manual < Number.MAX_SAFE_INTEGER)
            .sort((a, b) => a.manual - b.manual) ?? [];
        const i = order.indexOf(next);
        return i >= 0 && (order[i + 1]?.key ?? null) === change.before;
      };
      check();
    } catch (error) {
      if (pending !== token) return;
      if ((error as { submissionUnknown?: boolean }).submissionUnknown === false)
        settle("Request declined");
      else report("Outcome unknown · check before retrying");
    }
  }
  return {
    run,
    updated() {
      revision++;
      check();
    },
    reset() {
      settle();
    },
  };
}
