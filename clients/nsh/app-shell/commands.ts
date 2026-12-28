import { locate, type Group } from "../features/sidebar/index";
import type { Mutation } from "../features/sidebar/Sidebar";
import type { Target, WorkbenchHost } from "./contracts";

type Receipt = {
  method?: string;
  commandId?: string;
  projectId?: string;
  admissionState: string;
  submissionUnknown?: boolean;
  threadId?: string;
  receipt?: { threads?: Record<string, { title?: string }>; threadId?: string; result?: { threadId?: string } };
};
export function commands(
  host: WorkbenchHost,
  groups: () => Group[],
  select: (target: Target) => void,
  report: (message: string) => void,
) {
  type Pending = {
    confirm: () => boolean;
    epoch: number;
    creating?: boolean;
    recover?: () => Promise<void>;
  };
  let pending: Pending | undefined;
  let revision = 0;
  let diagnostic: { stage: string; method: string; generation?: string; code: string } | undefined;
  function settle(message = "") {
    pending = undefined;
    report(message);
  }
  function check() {
    if (pending && pending.epoch < revision && pending.confirm()) settle();
  }
  async function run(group: Group, change?: Mutation, options?: { shouldSelect?: () => boolean }) {
    if (pending) return change ? undefined : pending.recover?.();
    if (!host.command) return;
    const { projectId, alias, serviceGeneration } = group.project;
    const row = change?.row;
    if (row && locate(groups(), row.target) !== row) return;
    // 仅由 CLI 登记的线程没有工作台写入归属，不可用项目 ID 猜测资料库来源。
    if (change?.operation === "renameThread" && (!alias?.projectId || !alias.sourceId)) return;
    const title = change?.operation === "renameThread" ? change.title.trim() : undefined;
    if (title !== undefined && (!title || title.length > 200 || title === row?.title)) return;
    const rename = title === undefined ? undefined : { title, commandId: crypto.randomUUID() };
    const manage = change?.operation === "archive" || change?.operation === "unarchive";
    const method = !change ? "session.create" : manage ? "manage.command" : "library.command";
    const fields = change
      ? {
          sourceId: alias?.sourceId,
          threadId: change.row.summary.id,
          operation: change.operation,
          ...rename,
          ...(change.operation === "pinThread" ? { pinned: !change.row.pinned } : {}),
          ...(change.operation === "orderSidebarThread" ? { before: change.before } : {}),
        }
      : {};
    const token: Pending = { confirm: (): boolean => false, epoch: revision };
    pending = token;
    report("Waiting for confirmation…");
    if (!change) {
      token.creating = true;
      const commandId = crypto.randomUUID();
      const owner = host.authority?.();
      let reading = false;
      let generation = serviceGeneration;
      diagnostic = undefined;
      function record(stage: string, method: string, error: unknown) {
        if (pending !== token) return;
        const code = (error as { code?: unknown })?.code;
        diagnostic = {
          stage,
          method,
          generation:
            generation && /^[a-zA-Z0-9_-]{1,64}$/.test(generation) ? generation : undefined,
          code: typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "UNKNOWN",
        };
      }
      async function refreshCreated() {
        try {
          await host.refreshShell?.();
        } catch (error) {
          if (pending !== token) return;
          record("refresh", "shell.subscribe", error);
          report("Created · click New to refresh");
        }
      }
      function accept(result: Receipt) {
        if (
          pending !== token ||
          !result ||
          (result.projectId && result.projectId !== projectId) ||
          (result.commandId && result.commandId !== commandId)
        )
          return false;
        if (result.admissionState === "rejected" && !result.submissionUnknown) {
          settle("Request declined");
          return true;
        }
        const threadId =
          result.threadId ?? result.receipt?.threadId ?? result.receipt?.result?.threadId;
        if (result.admissionState !== "accepted" || result.submissionUnknown || !threadId)
          return false;
        token.confirm = () => {
          if (!locate(groups(), { projectId, threadId })) return false;
          // 保留原 commandId 创建结算，仅当发起新建时的导航纪元仍有效时才自动选中，避免迟到结果关闭较新的槽或劫持切换。
          if (!options?.shouldSelect || options.shouldSelect()) {
            select({ projectId, threadId });
          }
          return true;
        };
        token.recover = refreshCreated;
        check();
        return true;
      }
      if (!generation && host.activateProject) {
        try {
          const activated = await host.activateProject(projectId);
          if (pending !== token) return;
          generation = activated.serviceGeneration;
          if (
            host.connectionIdentity?.()?.connectionId !== activated.connectionId ||
            groups().find((g) => g.project.projectId === projectId)?.project.serviceGeneration !==
              generation
          )
            throw Error("RESYNC_REQUIRED");
        } catch (error) {
          record("activate", "project.activate", error);
          if (pending === token) settle("Not sent · project.activate/RESYNC_REQUIRED");
          return;
        }
      }
      token.epoch = revision;
      const recover = async () => {
        const now = host.authority?.();
        if (
          reading ||
          pending !== token ||
          !host.readFrozenReceipt ||
          now?.hostId !== owner?.hostId ||
          now?.principal !== owner?.principal
        )
          return;
        reading = true;
        try {
          const result = (await host.readFrozenReceipt(projectId, commandId)) as Receipt;
          if (result?.commandId === commandId && accept(result) && pending === token)
            await token.recover?.();
        } catch (error) {
          record("receipt", "command.read", error);
          // 无法核对时只保留原操作，下一次点击或重连只查回执。
        } finally {
          reading = false;
        }
      };
      let result: Receipt | undefined;
      try {
        result = await host.command<Receipt>(method, {
          projectId,
          serviceGeneration: generation,
          commandId,
        });
      } catch (error) {
        if (pending !== token) return;
        record("admission", method, error);
        const failure = error as {
          commandId?: string;
          notDispatched?: boolean;
          submissionUnknown?: boolean;
        };
        if (failure?.notDispatched) return settle("Not sent · session.create/RESYNC_REQUIRED");
        if (failure?.submissionUnknown === false && failure.commandId === commandId)
          return settle("Request declined");
      }
      if (pending !== token) return;
      if (result && accept(result)) {
        if (pending === token) await token.recover?.();
        return;
      }
      if (result) record("admission", method, result);
      token.recover = recover;
      report("Outcome unknown · click New to check receipt");
      return recover();
    }
    try {
      const result = await host.command<Receipt>(method, {
        projectId: alias?.projectId ?? projectId,
        serviceGeneration,
        ...fields,
      });
      if (pending !== token) return;
      if (rename && (result?.commandId !== rename.commandId || result.method !== method ||
          result.submissionUnknown !== false)) return settle("Outcome unknown · check before retrying");
      if (result.admissionState === "rejected") return settle("Request declined");
      if (rename && (result.admissionState !== "accepted" ||
          result.receipt?.threads?.[change.row.key]?.title !== rename.title))
        return settle("Outcome unknown · check before retrying");
      if (result.admissionState !== "accepted" || result.submissionUnknown) {
        report("Outcome unknown · check before retrying");
        return;
      }
      token.confirm = () => {
        const next = locate(groups(), change.row.target);
        if (!next) return false;
        if (change.operation === "renameThread") return next.title === title;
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
      else if (rename) settle("Outcome unknown · check before retrying");
      else report("Outcome unknown · check before retrying");
    }
  }
  return {
    run,
    lastCreateDiagnostic: () => diagnostic,
    updated() {
      revision++;
      check();
    },
    reconnected() {
      void pending?.recover?.();
    },
    reset() {
      if (!pending?.recover && !pending?.creating) settle();
    },
  };
}
