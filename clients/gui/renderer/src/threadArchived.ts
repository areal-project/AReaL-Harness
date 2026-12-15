/** Core 的归档拒绝也可能经 desktop.command 包装为 COMMAND_FAILED。 */
export function isThreadArchived(cause: unknown) {
  if (!cause || typeof cause !== "object") return false;
  const { code, message } = cause as { code?: unknown; message?: unknown };
  return (
    code === "THREAD_ARCHIVED" ||
    ((code === undefined || code === "COMMAND_FAILED") &&
      typeof message === "string" &&
      /^THREAD_ARCHIVED(?:$|:)/.test(message))
  );
}
