export function createScopedReadGuard() {
  let epoch = 0;
  return {
    begin: () => ++epoch,
    isCurrent: (token: number) => token === epoch,
    invalidate() {
      epoch++;
    },
  };
}

type QueueState = {
  tail: Promise<void>;
  owner?: object;
  active?: { owner: object; unwatch: () => Promise<void> };
};

// 同一组互斥订阅共用一个模块级队列实例。宿主对象之间互不等待。
export function createHostSerializedWatchQueue<HostKey extends object>() {
  const hosts = new WeakMap<HostKey, QueueState>();
  function queueFor(host: HostKey) {
    let queue = hosts.get(host);
    if (!queue) {
      queue = { tail: Promise.resolve() };
      hosts.set(host, queue);
    }
    return queue;
  }

  function open<T>(host: HostKey, watch: () => Promise<T>, unwatch: (value: T) => Promise<void>) {
    const queue = queueFor(host);
    // 必须在第一个 await 前移交所有权，旧实例的事件和 dispose 不得影响新订阅。
    const owner = {};
    queue.owner = owner;
    const isCurrent = () => queue.owner === owner;
    function enqueue<R>(step: () => Promise<R>) {
      const result = queue.tail.then(step);
      queue.tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    }
    async function release() {
      if (!queue.active) return;
      // 接管方也接管清理责任。若 unwatch 失败，接管方直接卸载仍能释放旧句柄。
      queue.active.owner = owner;
      await queue.active.unwatch();
      queue.active = undefined;
    }
    function acquire(initial: boolean) {
      return enqueue(async () => {
        // 新实例即使在排队时已卸载，也要兑现接管时对前一订阅的释放。
        if (!initial && !isCurrent()) return;
        await release();
        if (!isCurrent()) return;
        const value = await watch();
        queue.active = { owner, unwatch: () => unwatch(value) };
        if (isCurrent()) return value;
        await release();
      });
    }
    function dispose() {
      if (isCurrent()) queue.owner = undefined;
      return enqueue(async () => {
        if (queue.active?.owner === owner) await release();
      });
    }
    return { ready: acquire(true), reopen: () => acquire(false), dispose, isCurrent };
  }
  return { open };
}
