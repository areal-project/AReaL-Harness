type Request = { name: string; params: Record<string, unknown> };
type CommandPage = {
  evaluate<T>(invoke: (request: Request) => Promise<T>, request: Request): Promise<T>;
};

// 复用当前窗口已认证的 Host 连接，让准入、Side 归属及订阅刷新与工作台一致。
export function hostCommandResult(page: CommandPage, name: string, params: Request["params"]) {
  return page.evaluate(
    async ({ name, params }) => {
      const observer = (
        globalThis as typeof globalThis & {
          [key: symbol]: { call(name: string, params: Request["params"]): Promise<unknown> };
        }
      )[Symbol.for("areal.host.read")];
      if (!observer?.call) throw new Error("Host workbench is unavailable");
      try {
        return { ok: true as const, value: await observer.call(name, params) };
      } catch (cause) {
        // Playwright 序列化 Error 时会丢失 Host 的原请求与 UNKNOWN 回执字段。
        const fields = typeof cause === "object" && cause !== null ? cause : {};
        return {
          ok: false as const,
          error: { ...fields, message: cause instanceof Error ? cause.message : String(cause) },
        };
      }
    },
    { name, params },
  );
}

export async function callHost(page: CommandPage, name: string, params: Request["params"]) {
  const result = await hostCommandResult(page, name, params);
  if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
  return result.value;
}
