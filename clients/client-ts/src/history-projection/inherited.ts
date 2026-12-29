export function expandInherited(ownTurnCount: number) {
  return ownTurnCount === 0;
}

type Token = { snapshotId: string };

// 每个订阅独享一个读取器。同一快照重读也要换令牌，防止旧页覆盖新结果。
export function inheritedRead<T>() {
  let loading: Token | undefined;
  let failed: string | undefined;
  let result: { snapshotId: string; value: T } | undefined;
  return {
    begin(snapshotId: string, live: boolean, retry = false) {
      if (result?.snapshotId !== snapshotId) result = undefined;
      if (failed !== snapshotId || retry) failed = undefined;
      if (!live || loading?.snapshotId !== snapshotId) loading = undefined;
      if (!snapshotId || !live || result || failed || loading) return;
      loading = { snapshotId };
      return loading;
    },
    reset() {
      loading = failed = result = undefined;
    },
    current: (token: Token) => loading === token,
    settle(token: Token, live: boolean, value?: T) {
      if (loading !== token) return false;
      loading = undefined;
      if (live) {
        if (value === undefined) failed = token.snapshotId;
        else result = { snapshotId: token.snapshotId, value };
      }
      return true;
    },
    status: () => loading ? "loading" as const : failed ? "failed" as const : undefined,
    result: () => result,
  };
}
