// Host 每条连接仅持有一个 attachment.read 游标，聊天和浏览器必须共享整次下载的排队顺序。
const transfers = new Map<string, Promise<void>>();

export async function downloadAttachment<T>(connectionId: string, read: () => Promise<T>) {
  const previous = transfers.get(connectionId);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  transfers.set(connectionId, pending);
  try {
    if (previous) await previous;
    return await read();
  } finally {
    if (transfers.get(connectionId) === pending) transfers.delete(connectionId);
    release();
  }
}
