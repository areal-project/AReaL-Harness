import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { applyPatch, sanitize } from "../../client-ts/src/session/conversation.ts";
import {
  ShellProjection,
  ThreadIndex,
  sidebarPage,
  sidebarMove,
  sidebarSearch,
} from "../../client-ts/src/session/navigation.ts";
import { SessionProjection } from "../../client-ts/src/session/projection.ts";
import {
  sendReceipt,
  selectReceipt,
  decideCommand,
  commandOutcome,
  closedSideOutcome,
  taskDraftTimeZone,
} from "../../client-ts/src/session/receipts.ts";

const data = JSON.parse(
  readFileSync(
    new URL("../../../schemas/client-state-contract-vectors.json", import.meta.url),
    "utf8",
  ),
);
const json = JSON.stringify;
let count = 0;
for (const [group, cases] of Object.entries(data)) {
  if (!Array.isArray(cases)) continue;
  for (const item of cases) {
    count++;
    test(group + " / " + item.name, () => {
      const i = item.input,
        id = { ...data.identity, sequence: 1 };
      let result;
      switch (group) {
        case "conversationPatch": {
          let s = item.snapshot ?? data.snapshot;
          try {
            for (const patch of item.patches) s = applyPatch(s, patch).snapshot;
          } catch {
            s = null;
          }
          result = s;
          break;
        }
        case "sessionStream": {
          const session = new SessionProjection();
          session.installSession(json(id), json({ kind: "live" }), json(data.snapshot));
          const effects = session.applyEvent(json({ ...item.event, identity: item.event }));
          assert.equal(effects.includes("resubscribeSession"), item.resubscribe);
          assert.equal(session.freshness, item.state);
          result = JSON.parse(session.snapshotJson);
          break;
        }
        case "shellDelta": {
          const shell = new ShellProjection();
          shell.installShellSnapshot(json(data.identity), json(data.shell));
          try {
            shell.applyShellDelta(json(id), json(item.delta));
            result = shell.view;
          } catch {
            result = null;
          }
          break;
        }
        case "sidebarPage":
          result = sidebarPage(i.rows, i.limit ?? undefined);
          break;
        case "sidebarMove":
          result = sidebarMove(i.rows, i.index, i.limit ?? undefined);
          break;
        case "sidebarSearch":
          result = sidebarSearch(i.rows, i.archived, i.needle);
          break;
        case "findInThread": {
          const idx = new ThreadIndex();
          idx.replaceFindRows("t", json(i.initial), false);
          const hit = JSON.parse(idx.findInThread("中")).hits[0];
          idx.replaceFindRows(i.threadId, json(i.rows), i.historyComplete);
          result = {
            previousCurrent: idx.isCurrentHit(hit.rowKey, hit.revision),
            result: JSON.parse(idx.findInThread(i.needle)),
          };
          break;
        }
        case "displayCache": {
          const { host: h, session: s } = i;
          result = {
            read: json([
              h.hostId,
              h.hostGeneration,
              s.projectId,
              s.serviceGeneration,
              s.threadId,
              s.access?.kind === "persisted" ? s.access.snapshotId : null,
            ]),
            display: json([h.hostId, s.projectId, s.threadId]),
            sanitized: {
              ...s,
              cachedDisplay: true,
              snapshot: s.snapshot?.thread ? sanitize(s.snapshot) : s.snapshot,
            },
          };
          break;
        }
        case "commandDecision": {
          switch (i.op) {
            case "admit":
            case "settle":
              result = decideCommand(i.result, i.op);
              break;
            case "outcome":
              result = commandOutcome(i.result, i.requestId);
              break;
            case "zone":
              result = taskDraftTimeZone(i.configuration);
              break;
            case "close":
              result = closedSideOutcome(i.threadId);
              break;
            default:
              assert.fail(i.op);
          }
          break;
        }
        case "receiptSelection":
          result = selectReceipt(i);
          break;
        case "recoveryAndReceipt": {
          const session = new SessionProjection();
          const requestId = item.result.commandId;
          assert.ok(session.beginSubmission(requestId, "p", "thread", item.draftRevision));
          assert.deepEqual(JSON.parse(session.onTransportLost("offline")), []);
          assert.equal(session.pendingUnknownCount, 1);
          assert.equal(session.beginSubmission(requestId, "p", "thread", item.current), false);
          assert.deepEqual(JSON.parse(session.onConnected()), [
            {
              kind: "recovery",
              effect: {
                kind: "checkCommandReceipt",
                projectId: "p",
                threadId: "thread",
                requestId,
              },
            },
          ]);
          const receipt = sendReceipt("p", "thread", requestId, item.result);
          assert.equal(
            receipt.outcome === "stillUnknown" ? "unknown" : receipt.outcome,
            item.state,
          );
          if (receipt.outcome === "rejected") assert.equal(receipt.noMutation, item.noMutation);
          const effects = session.settleSubmissionReceipt(requestId, json(receipt), item.current);
          assert.equal(effects.includes("clearDraftIfRevisionMatches"), item.clear);
          assert.equal(session.pendingUnknownCount, item.state === "unknown" ? 1 : 0);
          return;
        }
        default:
          assert.fail(group);
      }
      assert.deepEqual(result, item.expected);
    });
  }
}
assert.equal(count, 111);

test("malformed commands, wrong projects and conflicting queue and turn identities cannot confirm a send", () => {
  assert.throws(() => sidebarPage(JSON.parse("{}")));
  assert.throws(() => selectReceipt(JSON.parse("{}")));
  assert.throws(() => decideCommand(JSON.parse("["), "admit"));
  const send = {
    commandId: "id",
    method: "session.send",
    admissionState: "accepted",
    submissionUnknown: false,
    target: { threadId: "t" },
  };
  for (const extra of [
    { target: { threadId: "t", projectId: "other" } },
    { projectId: "other" },
    { queueItemId: "q", turnId: "v" },
    { threadId: "other" },
    { error: { commandId: "other" } },
  ])
    assert.deepEqual(sendReceipt("p", "t", "id", { ...send, ...extra }), {
      outcome: "stillUnknown",
    });
});
