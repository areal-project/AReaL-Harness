// Adapted from T3 Code. MIT, Copyright (c) 2026 T3 Tools Inc.

import * as NodeChildProcess from "node:child_process";

import type {
  CapturedWindowAccessibilityContext,
  SnapShotAccessibilityRequest,
} from "./SnapShotAccessibility.js";

const START_TIMEOUT_MS = 1_000;
const RESULT_TIMEOUT_MS = 4_000;

export type AccessibilityRead = {
  readonly started: Promise<void>;
  readonly result: Promise<CapturedWindowAccessibilityContext | undefined>;
};

export type AccessibilityProcess = {
  readonly alive: boolean;
  readonly exited: Promise<void>;
  readonly read: (request: SnapShotAccessibilityRequest) => AccessibilityRead;
  readonly close: () => void;
};

export type AccessibilityProcessPool = {
  readonly warm: () => void;
  readonly suspendForInstall: () => Promise<void>;
  readonly resumeAfterInstall: () => void;
  readonly cool: () => void;
  readonly read: (request: SnapShotAccessibilityRequest) => AccessibilityRead;
  readonly close: () => void;
};

type AccessibilityMessage =
  | "ready"
  | "started"
  | { readonly type: "result"; readonly context?: CapturedWindowAccessibilityContext };

const completedRead = (context?: CapturedWindowAccessibilityContext): AccessibilityRead => ({
  started: Promise.resolve(),
  result: Promise.resolve(context),
});

const unavailableProcess = (): AccessibilityProcess => ({
  alive: false,
  exited: Promise.resolve(),
  read: () => completedRead(),
  close: () => undefined,
});

export function startSnapShotAccessibilityProcess(workerPath: string): AccessibilityProcess {
  let worker: NodeChildProcess.ChildProcess;
  try {
    worker = NodeChildProcess.fork(workerPath, ["read"], {
      // Electron's default macOS Helper executable lacks the main app's Accessibility grant.
      execPath: process.execPath,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
      },
      execArgv: [],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
  } catch {
    return unavailableProcess();
  }

  const exited = promiseResolvers<void>();
  let escalation: NodeJS.Timeout | undefined;
  let ready = false;
  let request: SnapShotAccessibilityRequest | undefined;
  let startedResolve: (() => void) | undefined;
  let resultResolve: ((value: CapturedWindowAccessibilityContext | undefined) => void) | undefined;
  let startTimeout: ReturnType<typeof setTimeout> | undefined;
  let resultTimeout: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let settledContext: CapturedWindowAccessibilityContext | undefined;

  const clearTimers = () => {
    if (startTimeout) clearTimeout(startTimeout);
    if (resultTimeout) clearTimeout(resultTimeout);
  };
  const finish = (context?: CapturedWindowAccessibilityContext) => {
    if (settled) return;
    settled = true;
    settledContext = context;
    clearTimers();
    startedResolve?.();
    resultResolve?.(context);
    if (worker.pid && worker.exitCode === null && worker.signalCode === null) {
      worker.kill("SIGTERM");
      escalation = setTimeout(() => worker.kill("SIGKILL"), 1_000);
      escalation.unref();
    }
  };
  const sendRequest = () => {
    if (!ready || !request || settled) return;
    startTimeout ??= setTimeout(() => finish(), START_TIMEOUT_MS);
    startTimeout.unref();
    try {
      worker.send(request, (error) => {
        if (error) finish();
      });
    } catch {
      finish();
    }
  };

  worker.on("message", (rawMessage) => {
    const message = rawMessage as AccessibilityMessage;
    if (message === "ready") {
      ready = true;
      sendRequest();
    } else if (message === "started") {
      if (startTimeout) clearTimeout(startTimeout);
      startedResolve?.();
    } else {
      finish(message.context);
    }
  });
  // 返回读取结果或发出信号都不能证明子进程已经释放安装包。启动失败可能只有 close。
  const onExit = () => {
    finish();
    clearTimeout(escalation);
    exited.resolve();
  };
  worker.on("error", () => finish());
  worker.once("exit", onExit);
  worker.once("close", onExit);

  return {
    exited: exited.promise,
    get alive() {
      return !settled;
    },
    read: (nextRequest) => {
      if (settled) return completedRead(settledContext);
      request = nextRequest;
      const started = promiseResolvers<void>();
      const result = promiseResolvers<CapturedWindowAccessibilityContext | undefined>();
      startedResolve = started.resolve;
      resultResolve = result.resolve;
      resultTimeout = setTimeout(() => finish(), RESULT_TIMEOUT_MS);
      resultTimeout.unref();
      sendRequest();
      return { started: started.promise, result: result.promise };
    },
    close: () => finish(),
  };
}

export function makeSnapShotAccessibilityProcessPool(workerPath: string): AccessibilityProcessPool {
  let standby: AccessibilityProcess | undefined;
  const workers = new Set<AccessibilityProcess>();
  let closed = false;
  let suspended = false;

  const start = () => {
    const worker = startSnapShotAccessibilityProcess(workerPath);
    workers.add(worker);
    void worker.exited.then(() => workers.delete(worker));
    return worker;
  };
  const warm = () => {
    if (closed || suspended || standby?.alive) return;
    standby = start();
  };
  const cool = () => {
    standby?.close();
    standby = undefined;
  };

  const stopAll = () => {
    standby = undefined;
    for (const worker of workers) worker.close();
  };

  return {
    warm,
    cool,
    suspendForInstall: async () => {
      suspended = true;
      stopAll();
      await Promise.all(Array.from(workers, (worker) => worker.exited));
    },
    resumeAfterInstall: () => {
      suspended = false;
    },
    read: (request) => {
      if (closed || suspended) return completedRead();
      const worker = standby?.alive ? standby : start();
      standby = undefined;
      warm();
      return worker.read(request);
    },
    close: () => {
      closed = true;
      stopAll();
    },
  };
}

function promiseResolvers<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}
