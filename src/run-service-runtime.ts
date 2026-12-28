import {
  RunServiceManager,
  type RunServiceManagerListResult,
  type RunServiceManagerLogsResult,
  type RunServiceManagerOptions,
  type RunServiceManagerStartResult,
  type RunServiceStatusResult,
  type RunServiceManagerStopResult,
} from "./run-service-manager.ts";
import {
  RunServiceServer,
  type RunServiceServerInfo,
} from "./run-service-server.ts";
import type {
  RunServiceAction,
  RunServiceToolInput,
} from "./run-service-tool.ts";

const STOP_ALL_TIMEOUT_MS = 3000;

export interface RunServiceAbortedResult {
  action: RunServiceAction;
  status: "failed";
  code: "aborted";
  message: string;
}

export interface RunServiceExecuteOptions {
  signal?: AbortSignal | undefined;
}

export type RunServiceRuntimeResult =
  | RunServiceManagerStartResult
  | RunServiceStatusResult
  | RunServiceManagerLogsResult
  | RunServiceManagerStopResult
  | RunServiceManagerListResult
  | RunServiceAbortedResult;

/** 会话级负责 run-service 管理器及其回环 HTTP 服务器。 */
export class RunServiceRuntime {
  private readonly manager: RunServiceManager;
  private readonly server: RunServiceServer;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | undefined;

  constructor(options: RunServiceManagerOptions) {
    this.manager = new RunServiceManager(options);
    this.server = new RunServiceServer(this.manager);
  }

  async start(): Promise<RunServiceServerInfo> {
    if (this.shuttingDown) throw new Error("run service 运行时正在关闭");
    const info = await this.server.listen();
    if (this.shuttingDown)
      throw new Error("run service 运行时在启动过程中已关闭");
    return info;
  }

  async execute(
    args: RunServiceToolInput,
    options: RunServiceExecuteOptions = {},
  ): Promise<RunServiceRuntimeResult> {
    if (this.shuttingDown) throw new Error("run service 运行时正在关闭");
    const pending = this.dispatch(args);
    const signal = options.signal;
    if (!signal) return pending;
    const aborted = (): RunServiceRuntimeResult => ({
      action: args.action,
      status: "failed",
      code: "aborted",
      message: "run service 请求已被取消",
    });
    if (signal.aborted) {
      // manager 会继续运行被放弃的操作；吞掉它最终的 rejection。
      pending.catch(() => {});
      return aborted();
    }
    return await new Promise<RunServiceRuntimeResult>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        pending.catch(() => {});
        resolve(aborted());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      pending.then(
        (result) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
        (error) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  private dispatch(
    args: RunServiceToolInput,
  ): Promise<RunServiceRuntimeResult> {
    switch (args.action) {
      case "start":
        return this.manager.start(args);
      case "status":
        return this.manager.status(args.service);
      case "logs":
        return this.manager.logs(args.service, {
          tail_lines: args.tail_lines,
          tail_bytes: args.tail_bytes,
        });
      case "stop":
        return this.manager.stop(args.service);
      case "list":
        return this.manager.list();
    }
  }

  shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.shutdownPromise ??= this.shutdownInternal();
    return this.shutdownPromise;
  }

  private async shutdownInternal(): Promise<void> {
    // 先同时启动两个操作再等待，即使某个资源缓慢或失败，
    // 关停过程仍有时间上限。
    let close: Promise<void>;
    try {
      close = this.server.close();
    } catch (error) {
      close = Promise.reject(error);
    }
    let stopAll: Promise<void>;
    try {
      stopAll = this.manager.stopAll(STOP_ALL_TIMEOUT_MS);
    } catch (error) {
      stopAll = Promise.reject(error);
    }
    const results = await Promise.allSettled([close, stopAll]);
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }
}
