import { batch, computed, signal } from "nsh";
import {
  destination,
  failure,
  memberAt,
  swarmSession,
  switchGeneration,
  type BoardAsk,
  type SwarmState,
  type SwarmTransport,
  type Target,
} from "../../../client-ts/src/swarm/index.ts";
import type { SwarmMember } from "../../../client-ts/generated/host-protocol.ts";
import { tr } from "../../shared/i18n";

export type DesktopSwarm = ReturnType<typeof createDesktopSwarm>;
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
  const next = switchGeneration();
  let session: ReturnType<typeof swarmSession> | undefined;
  let resumeId: string | undefined;
  const member = (target = active()) => memberAt(state().snapshot, target);
  const current = () => (member() ? state().snapshot : undefined);
  const visibleId = computed(() => current()?.swarmId);
  const issue = (cause: unknown) => {
    const { code, message } = failure(cause);
    return message === code ? code : code + " · " + message;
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
    });
  }
  async function attach(id?: string, reopen = false, resuming = false) {
    const transport = api(),
      parent = active();
    if (!transport || (!parent && !id)) return;
    const valid = next();
    const swarmId =
      id ??
      (
        await transport.call("swarm.open", {
          logicalProjectId: parent!.projectId,
          parentThreadId: parent!.threadId,
          ...(reopen && { reopenNewGeneration: true }),
        })
      ).swarmId;
    if (!valid() || (!resuming && active() !== parent)) return;
    const candidate = swarmSession(transport, swarmId, (s) => {
      if (session === candidate) state.set(s);
    });
    await candidate.start();
    if (!valid() || (!resuming && active() !== parent)) return candidate.stop();
    const snapshot = candidate.read().snapshot!;
    const coordinator = snapshot.members.find((m) => m.memberId === "coordinator");
    const switchParent = !resuming && !memberAt(snapshot, active());
    const target = coordinator && destination(coordinator);
    if (switchParent && (!id || !target)) {
      await candidate.stop();
      throw Error(tr("Session unavailable"));
    }
    batch(() => {
      stop();
      session = candidate;
      state.set(candidate.read());
      resumeId = swarmId;
    });
    // 重连只恢复订阅，不能抢占用户现在选中的会话。
    if (switchParent && target) await select(target);
    await candidate.refresh();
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
    if (!target) throw Error(tr("Session unavailable"));
    const valid = next();
    reply.set(undefined);
    await select(target);
    if (valid() && member()?.memberId === m.memberId) reply.set(ask);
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
    wide,
    tab,
    reply,
    member,
    current,
    visibleId,
    run,
    connect,
    attach,
    drill,
    direct,
    readOnly,
    stop,
    session: () => session!,
    canWrite: () => current()?.status === "open" && !busy(),
  };
}
