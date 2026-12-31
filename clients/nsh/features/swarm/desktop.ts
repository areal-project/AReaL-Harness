import { batch, computed, signal } from "nsh";
import {
  destination,
  failure,
  memberAt,
  ownsSwarmSelection,
  swarmSession,
  switchGeneration,
  type BoardAsk,
  type SwarmState,
  type SwarmTransport,
  type Target,
} from "../../../client-ts/src/swarm/index.ts";
import type { SwarmMember } from "../../../client-ts/generated/host-protocol.ts";
import { isGenerationDiagnostic, statusText, tr } from "../../shared/i18n";

export type DesktopSwarm = ReturnType<typeof createDesktopSwarm>;

// Normalize a Swarm opened inside an existing worktree back to its root logical project ID
// so domain.worktree.watch/list resolves all sibling member worktrees accurately.
export function resolveSwarmLogicalProjectId(
  logicalProjectId: string | undefined,
  projects: readonly { projectId: string; logicalProjectId?: string }[],
): string | undefined {
  if (!logicalProjectId) return undefined;
  const match = projects.find((project) => project.projectId === logicalProjectId);
  return match?.logicalProjectId ?? logicalProjectId;
}

export function createDesktopSwarm(
  active: () => Target | null,
  select: (target: Target) => Promise<void>,
  notice: (message: string) => void,
) {
  const api = signal<SwarmTransport | undefined>(undefined);
  const state = signal<SwarmState>({});
  const error = signal("");
  const busy = signal(false);
  const wide = signal(false);
  const tab = signal("Overview");
  const reply = signal<BoardAsk | undefined>(undefined);
  const resumed = signal(false);
  const next = switchGeneration();
  let session: ReturnType<typeof swarmSession> | undefined;
  let resumeId: string | undefined;
  const member = (target = active()) => memberAt(state().snapshot, target);
  const current = () => (member() ? state().snapshot : undefined);
  const visibleId = computed(() => current()?.swarmId);
  const issue = (cause: unknown) => {
    const { code, message } = failure(cause);
    const detail = message === code ? code : code + " · " + message;
    return isGenerationDiagnostic(detail) ? statusText(detail) : detail;
  };
  async function run(action: () => Promise<unknown>) {
    if (busy()) return;
    const transport = api();
    busy.set(true);
    error.set("");
    try {
      await action();
    } catch (e) {
      if (api() === transport) error.set(issue(e));
    } finally {
      if (api() === transport) busy.set(false);
    }
  }
  async function board(topic?: string, more = false) {
    if (!session) return;
    const owner = session;
    error.set("");
    try {
      await owner.board(topic, more);
    } catch (e) {
      if (owner === session) error.set(issue(e));
    }
  }
  function stop() {
    next();
    const old = session;
    session = undefined;
    if (old) void old.stop().catch((e) => notice(issue(e)));
    batch(() => {
      state.set({});
      reply.set(undefined);
      wide.set(false);
      tab.set("Overview");
      resumed.set(false);
    });
  }
  async function attach(id?: string, reopen = false, resuming = false, created?: Target) {
    const transport = api(),
      previous = active(),
      parent = created ?? previous;
    if (!transport || (!parent && !id)) return;
    const valid = next();
    const stale = () => !valid() || (!resuming && !ownsSwarmSelection(previous, active(), created));
    const swarmId =
      id ??
      (
        await transport.call("swarm.open", {
          logicalProjectId: parent!.projectId,
          parentThreadId: parent!.threadId,
          ...(reopen && { reopenNewGeneration: true }),
        })
      ).swarmId;
    if (stale()) return;
    const candidate = swarmSession(transport, swarmId, (s) => {
      if (session === candidate) state.set(s);
    });
    await candidate.start();
    if (stale()) return candidate.stop();
    // 订阅省略已退休成员，关闭中的协调者也可能已不在基线中。
    let snapshot = candidate.read().snapshot!;
    const needsHistory = snapshot.status !== "open" ||
      !snapshot.members.some((m) => m.memberId === "coordinator");
    if (needsHistory) {
      await candidate.refresh();
      if (stale()) return candidate.stop();
      const { error: readError } = candidate.read();
      if (readError) {
        await candidate.stop();
        throw Object.assign(Error(readError.message), { code: readError.code });
      }
      snapshot = candidate.read().snapshot!;
    }
    const coordinator = snapshot.members.find((m) => m.memberId === "coordinator");
    const switchParent = !resuming && !memberAt(snapshot, parent);
    const target = coordinator && destination(coordinator);
    if (switchParent && (!id || !target)) {
      await candidate.stop();
      throw Error(tr("Session unavailable"));
    }
    batch(() => {
      stop();
      session = candidate;
      state.set(candidate.read());
      resumed.set(resuming);
      resumeId = swarmId;
    });
    // 重连只恢复订阅，不能抢占用户现在选中的会话。
    if (switchParent && target) await select(target);
    if (!needsHistory) await candidate.refresh();
  }
  function available(target?: Target) {
    const m = target && member(target);
    return Boolean(api()?.allows("swarm.open") && (!m || (m.memberId === "coordinator" && !m.target.readOnly && !reply())));
  }
  // A draft may publish the confirmed thread before or after its first send settles.
  async function ensureCoordinator(target: Target, created = false) {
    const previous = active();
    const transport = api();
    if (!created && (previous?.projectId !== target.projectId || previous.threadId !== target.threadId))
      throw Error(tr("Session unavailable"));
    if (!available(target) || busy()) throw Error(tr("Swarm is unavailable for this conversation."));
    busy.set(true);
    error.set("");
    try {
      if (!member(target)?.target.bound || state().snapshot?.status !== "open")
        await attach(undefined, false, false, created ? target : undefined);
      else if (state().error) await session?.refresh();
      const m = member(target);
      if (!ownsSwarmSelection(previous, active(), created ? target : undefined) || transport !== api() || state().error || state().snapshot?.status !== "open" ||
          m?.memberId !== "coordinator" || !m.target.bound || m.target.readOnly)
        throw Error(state().error?.message ?? tr("Session unavailable"));
    } catch (cause) {
      const detail = failure(cause);
      throw Error(tr("Could not open Swarm. {0}", detail.message || detail.code));
    } finally {
      if (transport === api()) busy.set(false);
    }
  }
  function connect(transport?: SwarmTransport) {
    if (transport === api()) return;
    stop();
    api.set(transport);
    busy.set(false);
    error.set("");
    if (transport && resumeId) void run(() => attach(resumeId, false, true));
  }
  async function drill(m: SwarmMember, ask?: BoardAsk) {
    const target = destination(m);
    const valid = next();
    error.set("");
    reply.set(undefined);
    try {
      if (!target) throw Error(tr("Session unavailable"));
      await select(target);
      if (valid() && member()?.memberId === m.memberId) reply.set(ask);
    } catch (e) {
      if (valid()) error.set(issue(e));
    }
  }
  function direct(target: Target) {
    const m = member(target);
    if (!m || (m.memberId === "coordinator" && !reply())) return;
    const owner = session;
    const ask = reply();
    return async (text: string, serviceGeneration: string) => {
      if (
        !owner ||
        owner !== session ||
        member()?.memberId !== m.memberId ||
        m.target.serviceGeneration !== serviceGeneration ||
        (ask && ask.targetMemberId !== m.memberId)
      )
        throw Error(tr("Session unavailable"));
      await owner.send(m.memberId, text, ask);
      if (reply() === ask) reply.set(undefined);
    };
  }
  function readOnly(projectId: string, threadId: string) {
    const m = member({ projectId, threadId });
    return !!m && m.state !== "retired" && m.target.readOnly;
  }
  return {
    api,
    state,
    error,
    busy,
    board,
    wide,
    tab,
    reply,
    resumed,
    member,
    current,
    visibleId,
    run,
    connect,
    attach,
    available,
    ensureCoordinator,
    drill,
    direct,
    readOnly,
    stop,
    session: () => session!,
    canWrite: () => current()?.status === "open" && !busy(),
  };
}
