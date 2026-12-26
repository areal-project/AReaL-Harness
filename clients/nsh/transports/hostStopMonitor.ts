// 每个连接各自观察原代。停机未决期间只查状态，不再次申请停机。
export function hostStopMonitor(
  clock: Pick<typeof globalThis, "setTimeout" | "clearTimeout">,
  probe: () => Promise<string>,
  publish: (state: string) => void,
  restart: () => Promise<string>,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let pending = false;
  const observe = async (continuous: boolean) => {
    if (disposed) return;
    const state = await probe().catch(() => "");
    if (disposed) return;
    if (state === "attachable") pending = false;
    if (state) publish(state);
    if (state === "changed" || disposed || (!continuous && !pending)) return;
    timer = clock.setTimeout(() => observe(continuous), !state || state === "attachable" ? 5000 : 1000);
  };
  return {
    watch: () => void observe(true),
    async restart() {
      if (disposed) return "detached";
      if (pending) return "unconfirmed";
      pending = true;
      const result = await restart().catch(() => "unconfirmed");
      pending = result === "unconfirmed" || result === "unsettledOperation";
      if (!pending && result.startsWith("{")) {
        try { pending = JSON.parse(result).category === "globalStopPending"; }
        catch { /* 无法识别的诊断交给上层展示。 */ }
      }
      if (pending && !disposed) timer = clock.setTimeout(() => observe(false), 1000);
      return result;
    },
    dispose() {
      disposed = true;
      clock.clearTimeout(timer);
    },
  };
}
