import { commandLine, toolCategory } from "./projection";
import type { Answer, Decision, Review, Interaction, SessionActions, Target } from "./types";

export type LoadState<T> =
  | { kind: "loading" }
  | { kind: "ready"; value: T }
  | { kind: "error"; code: string; message: string };
export function failure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string } | null)?.code ?? message;
  return { kind: "error" as const, code, message };
}
export function approvalScopes(review: Review): Decision[] {
  return review.body.effectivePermissions?.rememberAllowed === true
    ? ["allowOnce", "allowSession", "allowProject", "deny"]
    : ["allowOnce", "deny"];
}
function nullDict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}
function cloneNullDict<T>(source?: Record<string, T>): Record<string, T> {
  const copy = nullDict<T>();
  if (!source) return copy;
  for (const key of Object.keys(source)) {
    Object.defineProperty(copy, key, {
      value: source[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}
function setNullDict<T>(
  source: Record<string, T> | undefined,
  key: string,
  value: T,
): Record<string, T> {
  const next = cloneNullDict(source);
  Object.defineProperty(next, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return next;
}

export function validateAnswer(review: Review, answer: Answer) {
  if (
    !review.reviewToken ||
    new TextEncoder().encode(review.reviewToken).length > 2048 ||
    (review.expiresAt != null && review.expiresAt <= Date.now() / 1000)
  )
    throw Error("TARGET_CHANGED");
  if (review.kind === "approval") {
    if (
      !review.argumentsDigest ||
      !/^[a-f0-9]{64}$/i.test(review.argumentsDigest) ||
      typeof answer !== "string" ||
      !approvalScopes(review).includes(answer)
    )
      throw Error("Decision unavailable");
  } else {
    const questions = review.body.questions;
    if (
      review.kind !== "syncQuestion" ||
      !questions?.length ||
      questions.length > 8 ||
      typeof answer !== "object" ||
      !answer ||
      Array.isArray(answer) ||
      Object.keys(answer).length !== questions.length ||
      questions.some((q) => {
        if (!Object.hasOwn(answer, q.id)) return true;
        const v = answer[q.id];
        return (
          typeof v !== "string" ||
          !v.trim() ||
          new TextEncoder().encode(v).length > 4096 ||
          (!q.allowFreeText && !q.options.includes(v))
        );
      })
    )
      throw Error("Invalid answers");
  }
}

type Fields = Record<string, unknown>;
function record(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function approvalPayload(review: Review) {
  const args = review.body.effectiveArguments ?? {};
  const tool = review.body.tool ?? "";
  switch (toolCategory(tool)) {
    case "command":
      return {
        kind: "commandExecution",
        command: commandLine(args),
        cwd: typeof args.cwd === "string" ? args.cwd : undefined,
      } as const;
    case "fileEdit": {
      const entries = Array.isArray(args.files) ? args.files.filter(record) : [args];
      const files = entries.map((f) => ({
        path: String(f.path ?? f.file_path ?? ""),
        patches: Array.isArray(f.patches) ? f.patches.filter(record) : [f],
        diff: typeof f.patch === "string" ? f.patch : undefined,
      }));
      return { kind: "fileChange", files } as const;
    }
    case "browser": {
      const plan = record(args.plan) ? args.plan : args;
      return {
        kind: "browserAction",
        plan,
        steps: Array.isArray(plan.steps) ? plan.steps.filter(record) : [plan],
      } as const;
    }
    default:
      return { kind: "generic", tool, args } as const;
  }
}
export function decisionCard(review: Review) {
  const permissions = review.body.effectivePermissions;
  if (review.kind === "syncQuestion")
    return {
      kind: "question",
      review,
      questions: review.body.questions!.map((q) => ({ ...q, allowCustomText: q.allowFreeText })),
    } as const;
  return {
    kind: "approval",
    review,
    payload: approvalPayload(review),
    rememberAllowed: permissions?.rememberAllowed === true,
    decisions: approvalScopes(review),
    reviewFallback: permissions?.reviewFallback,
    expiresAt: review.expiresAt,
  } as const;
}
export type DecisionCard = ReturnType<typeof decisionCard>;
export type ApprovalCard = Extract<DecisionCard, { kind: "approval" }>;
export type QuestionCard = Extract<DecisionCard, { kind: "question" }>;
type Submission = {
  kind: "submitting" | "unknown" | "accepted";
  commandId: string;
  error?: ReturnType<typeof failure>;
};
type Draft = { step: number; answers: Record<string, string> };
const keyOf = (i: Interaction) => JSON.stringify([i.turnId, i.requestId]);
const targetOf = (i: Interaction): Target => ({ turnId: i.turnId, interactionId: i.requestId });

// 进程会话级未决决策锁表：按 [scope(主体/项目/线程), turnId, interactionId] 持久保存 UNKNOWN 锁与原 commandId，
// 切线程卸载/重挂载 ChatFeature 与 ExistingThreadWorkflow 后仍自动恢复锁定，绝不生成新 UUID 重发。
const SHARED_DECISION_SUBMISSIONS = new Map<string, Submission>();

export function clearSharedDecisionSubmissions() {
  SHARED_DECISION_SUBMISSIONS.clear();
}

// 每个 Workflow 持有独立队列与草稿；带 scope 时与进程级未决锁表同步，重连与切线程均不解除原命令未决锁。
export class DecisionController {
  private queue: Interaction[] = [];
  private selected = 0;
  private revision = 0;
  private generation?: number;
  private detail?: LoadState<DecisionCard>;
  private drafts = new Map<string, Draft>();
  private readonly submissions: Map<string, Submission>;
  private get item() {
    return this.queue[this.selected];
  }
  private get key() {
    return this.item ? keyOf(this.item) : "";
  }
  private submissionKey(itemKey = this.key) {
    if (!itemKey) return "";
    const prefix = this.scope?.();
    return prefix ? JSON.stringify([prefix, itemKey]) : itemKey;
  }
  constructor(
    private actions: () => SessionActions | undefined,
    private scope?: () => string,
  ) {
    this.submissions = scope ? SHARED_DECISION_SUBMISSIONS : new Map<string, Submission>();
  }
  snapshot() {
    const draft = this.drafts.get(this.key);
    return {
      generation: this.generation,
      queue: this.queue.slice(),
      selected: this.selected,
      count: this.queue.length,
      detail: this.detail,
      submission: this.submissions.get(this.submissionKey()),
      step: draft?.step ?? 0,
      answers: cloneNullDict(draft?.answers),
    };
  }
  update(interactions: readonly Interaction[], generation: number) {
    const previous = this.item,
      key = this.key;
    const hadApproval = this.queue.some(i => i.kind === "approval");
    this.queue = interactions.filter((i) => i.status === "pending")
      .sort((a, b) => Number(b.kind === "approval") - Number(a.kind === "approval"));
    // 新审批先于已打开的问题。手动切回问题后，重复快照不能抢走焦点。
    this.selected = !hadApproval && this.queue[0]?.kind === "approval" ? 0 : Math.max(
      0,
      this.queue.findIndex((i) => keyOf(i) === key),
    );
    if (
      generation !== this.generation ||
      key !== this.key ||
      previous?.argumentsDigest !== this.item?.argumentsDigest ||
      previous?.expiresAt !== this.item?.expiresAt
    )
      this.invalidate();
    this.generation = generation;
    for (const id of this.drafts.keys())
      if (!this.queue.some((i) => keyOf(i) === id)) this.drafts.delete(id);
    return this.snapshot();
  }
  invalidate() {
    this.revision++;
    this.detail = undefined;
  }
  async select(index: number) {
    if (!this.queue[index]) throw Error("Missing interaction");
    this.selected = index;
    return this.refresh();
  }
  async refresh() {
    const item = this.item,
      key = this.key,
      subKey = this.submissionKey(key),
      rev = ++this.revision;
    if (!item) throw Error("Missing interaction");
    this.detail = { kind: "loading" };
    try {
      const actions = this.actions();
      if (!actions) throw Error("Session unavailable");
      const lock = this.submissions.get(subKey);
      if (lock) {
        if (lock.kind === "unknown") {
          const outcome = await actions.decisionReceipt(lock.commandId, targetOf(item));
          if (rev !== this.revision) return;
          if (outcome === "rejected") this.submissions.delete(subKey);
          else this.submissions.set(subKey, { ...lock, kind: outcome });
        }
        if (this.submissions.has(subKey)) {
          this.detail = undefined;
          return;
        }
      }
      const review = await actions.review(targetOf(item));
      if (rev !== this.revision) return;
      if (
        review.turnId !== item.turnId ||
        review.interactionId !== item.requestId ||
        (item.argumentsDigest && review.argumentsDigest !== item.argumentsDigest) ||
        (item.kind === "approval") !== (review.kind === "approval")
      )
        throw Error("TARGET_CHANGED");
      const value = decisionCard(review);
      if (value.kind === "question") {
        const draft = this.drafts.get(key);
        const migrated = nullDict<string>();
        if (draft) {
          for (const q of value.questions) {
            if (Object.hasOwn(draft.answers, q.id)) {
              Object.defineProperty(migrated, q.id, {
                value: draft.answers[q.id],
                enumerable: true,
                writable: true,
                configurable: true,
              });
            }
          }
        }
        this.drafts.set(key, {
          step: Math.min(draft?.step ?? 0, value.questions.length - 1),
          answers: migrated,
        });
      }
      this.detail = { kind: "ready", value };
    } catch (error) {
      if (rev === this.revision) this.detail = failure(error);
    }
  }
  private question() {
    if (
      this.detail?.kind !== "ready" ||
      this.detail.value.kind !== "question" ||
      this.submissions.has(this.submissionKey())
    )
      throw Error("Question unavailable");
    return this.detail.value;
  }
  step(index: number) {
    if (!this.question().questions[index]) throw Error("Invalid question step");
    this.drafts.get(this.key)!.step = index;
  }
  answer(text: string, index?: number) {
    const questions = this.question().questions;
    const draft = this.drafts.get(this.key)!;
    const q = questions[index ?? draft.step];
    if (!q) throw Error("Invalid question step");
    // 草稿保留当前输入，提交前统一校验选项，避免无效编辑后误交旧答案。
    draft.answers = setNullDict(draft.answers, q.id, text);
  }
  async denyPending(item: Interaction, generation: number | undefined) {
    const actions = this.actions();
    const digest = item.argumentsDigest;
    if (!actions?.denyPending || generation !== this.generation || keyOf(item) !== this.key ||
        item.kind !== "approval" || this.item?.kind !== "approval" || digest !== this.item.argumentsDigest ||
        item.expiresAt !== this.item.expiresAt ||
        !digest || !/^[a-f0-9]{64}$/i.test(digest) || this.submissions.has(this.submissionKey()))
      throw Error("TARGET_CHANGED");
    this.invalidate();
    return this.dispatch((id) => actions.denyPending!(targetOf(item), digest, id));
  }
  async submit(card: DecisionCard, decision?: Decision) {
    const actions = this.actions(), key = this.key, subKey = this.submissionKey(key);
    if (
      !actions ||
      this.detail?.kind !== "ready" ||
      this.detail.value !== card ||
      this.submissions.has(subKey)
    )
      throw Error("TARGET_CHANGED");
    const answer = decision ?? this.drafts.get(key)?.answers;
    if (!answer) throw Error("Missing answer");
    try {
      validateAnswer(card.review, answer);
    } catch (error) {
      if (failure(error).code === "TARGET_CHANGED") await this.refresh();
      throw error;
    }
    return this.dispatch((id) => actions.respond(card.review, answer, id));
  }
  private async dispatch(send: (commandId: string) => Promise<void>) {
    const subKey = this.submissionKey(), rev = this.revision;
    const commandId = crypto.randomUUID();
    this.submissions.set(subKey, { kind: "submitting", commandId });
    try {
      await send(commandId);
      this.submissions.set(subKey, { kind: "accepted", commandId });
      if (rev === this.revision) this.detail = undefined;
    } catch (error) {
      const problem = failure(error);
      const e = error as { notDispatched?: boolean; submissionUnknown?: boolean };
      const stale = problem.code === "TARGET_CHANGED" && e?.submissionUnknown !== true;
      if (stale || e?.notDispatched || e?.submissionUnknown === false)
        this.submissions.delete(subKey);
      else this.submissions.set(subKey, { kind: "unknown", commandId, error: problem });
      if (rev === this.revision) {
        this.detail = problem;
        if (stale) await this.refresh();
      }
      throw error;
    }
  }
}
