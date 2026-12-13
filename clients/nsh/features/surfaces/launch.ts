import { openUrl } from "nsh";
import { keyOf, type Target } from "../sidebar/index";

export type Surface = "bots" | "trajectory";
export type BoundSession = {
  origin: string;
  generation: string;
  connection: string;
  target: Target | null;
  webProjectId?: string;
};
export function surfaceUrl(kind: Surface, bound: BoundSession, current: BoundSession | null) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(bound.origin);
  if (
    !match ||
    Number(match[1]) > 65535 ||
    !current ||
    !bound.generation ||
    !bound.connection ||
    bound.generation !== current.generation ||
    bound.connection !== current.connection ||
    bound.origin !== current.origin ||
    bound.webProjectId !== current.webProjectId ||
    (bound.target
      ? !current.target || keyOf(bound.target) !== keyOf(current.target)
      : !!current.target)
  )
    throw Error("Session expired");
  const root = bound.origin + "/?surface=";
  if (kind === "bots") return root + "bots";
  if (kind !== "trajectory" || !bound.target) throw Error("Select a conversation");
  const { threadId } = bound.target;
  const projectId = bound.webProjectId ?? bound.target.projectId;
  for (const id of [projectId, threadId]) {
    if (id.length > 256 || !/^[\w.:-]+$/.test(id) || id === "." || id === "..")
      throw Error("Invalid conversation");
  }
  return (
    root +
    "trajectory&projectId=" +
    encodeURIComponent(projectId) +
    "&threadId=" +
    encodeURIComponent(threadId)
  );
}
export async function launch(
  kind: Surface,
  bound: BoundSession,
  current: () => BoundSession | null,
) {
  const result = await openUrl(surfaceUrl(kind, bound, current()));
  if (!result.opened) throw Error("Could not open browser");
}
