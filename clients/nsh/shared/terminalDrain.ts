const globalTerminalDrainers = new Set<() => Promise<void> | void>();

export function registerAppTerminalDrain(fn: () => Promise<void> | void): () => void {
  globalTerminalDrainers.add(fn);
  return () => {
    globalTerminalDrainers.delete(fn);
  };
}

export async function drainAppTerminals() {
  await Promise.all([...globalTerminalDrainers].map((drain) => Promise.resolve(drain())));
}
