import { STREAM_UPDATE_INTERVAL_MS } from "./constants.ts";
import type { RecordStore } from "./record-store.ts";
import type {
  AgentRecord,
  AgentRun,
  ExecutionRequest,
  ProcessExecutor,
  RunError,
} from "./types.ts";

interface QueueTask {
  request: ExecutionRequest;
  controller: AbortController;
  abortListener?: () => void;
  parentSignal?: AbortSignal;
  resolve: (run: AgentRun) => void;
  promise: Promise<AgentRun>;
  started: boolean;
  settled: boolean;
  lastUpdate: number;
  updateTimer?: NodeJS.Timeout | undefined;
}

function abortError(message = "agent 运行已被取消"): RunError {
  return { kind: "aborted", message };
}

export class ExecutionManager {
  private readonly queue: QueueTask[] = [];
  private readonly tasks = new Set<QueueTask>();
  private readonly activeAgents = new Set<string>();
  private running = 0;
  private maxConcurrency: number;
  private shuttingDown = false;

  constructor(
    private readonly executor: ProcessExecutor,
    private readonly records: RecordStore,
    maxConcurrency: number,
  ) {
    this.maxConcurrency = Math.max(1, maxConcurrency);
  }

  setMaxConcurrency(value: number): void {
    this.maxConcurrency = Math.max(1, value);
    this.schedule();
  }

  isAgentBusy(agentId: string): boolean {
    return this.activeAgents.has(agentId);
  }

  activeCount(): number {
    return this.running;
  }

  queuedCount(): number {
    return this.queue.length;
  }

  runBatch(
    requests: ExecutionRequest[],
    signal?: AbortSignal,
  ): Promise<AgentRun[]> {
    const promises = requests.map((request) => this.submit(request, signal));
    this.schedule();
    return Promise.all(promises);
  }

  private submit(
    request: ExecutionRequest,
    signal?: AbortSignal,
  ): Promise<AgentRun> {
    const { record, run } = request;
    if (this.shuttingDown || this.activeAgents.has(record.id)) {
      run.status = "failed";
      run.error = this.shuttingDown
        ? abortError("扩展正在关闭")
        : { kind: "resume_busy", message: `agent ${record.id} 已有活动运行` };
      run.finishedAt = new Date().toISOString();
      return Promise.resolve(run);
    }

    this.activeAgents.add(record.id);
    record.runCount = Math.max(record.runCount, run.runIndex);
    record.runs.push(run);
    try {
      this.records.save(record);
    } catch (error) {
      record.runs.pop();
      this.activeAgents.delete(record.id);
      run.status = "failed";
      run.error = {
        kind: "unknown_failure",
        message: `持久化排队中的运行失败：${error instanceof Error ? error.message : String(error)}`,
      };
      run.finishedAt = new Date().toISOString();
      return Promise.resolve(run);
    }

    let resolve!: (run: AgentRun) => void;
    const promise = new Promise<AgentRun>((done) => {
      resolve = done;
    });
    const task: QueueTask = {
      request,
      controller: new AbortController(),
      resolve,
      promise,
      started: false,
      settled: false,
      lastUpdate: 0,
    };
    this.tasks.add(task);
    if (signal) {
      task.parentSignal = signal;
      task.abortListener = () => this.abortTask(task);
      if (signal.aborted) this.abortTask(task);
      else signal.addEventListener("abort", task.abortListener, { once: true });
    }
    if (!task.settled) this.queue.push(task);
    return promise;
  }

  private abortTask(task: QueueTask): void {
    task.controller.abort();
    if (!task.started && !task.settled) {
      const { run } = task.request;
      run.status = "aborted";
      run.error = abortError();
      run.finishedAt = new Date().toISOString();
      this.finish(task);
    }
  }

  private schedule(): void {
    while (
      !this.shuttingDown &&
      this.running < this.maxConcurrency &&
      this.queue.length > 0
    ) {
      const task = this.queue.shift();
      if (!task || task.settled) continue;
      if (task.controller.signal.aborted) {
        this.abortTask(task);
        continue;
      }
      this.running++;
      task.started = true;
      void this.executeTask(task);
    }
  }

  private async executeTask(task: QueueTask): Promise<void> {
    const { record, run } = task.request;
    run.status = "running";
    run.startedAt = new Date().toISOString();
    try {
      this.records.save(record);
      this.emit(task, true);
      const result = await this.executor.execute(
        { ...task.request, onUpdate: () => this.emit(task) },
        task.controller.signal,
      );
      if (result !== run) {
        const index = record.runs.indexOf(run);
        if (index >= 0) record.runs[index] = result;
        task.request.run = result;
      }
    } catch (error) {
      run.status = task.controller.signal.aborted ? "aborted" : "failed";
      run.error = task.controller.signal.aborted
        ? abortError()
        : {
            kind: "unknown_failure",
            message: error instanceof Error ? error.message : String(error),
          };
      run.finishedAt ||= new Date().toISOString();
    } finally {
      this.finish(task);
    }
  }

  private finish(task: QueueTask): void {
    if (task.settled) return;
    task.settled = true;
    const { record, run } = task.request;
    if (task.started) this.running = Math.max(0, this.running - 1);
    const queueIndex = this.queue.indexOf(task);
    if (queueIndex >= 0) this.queue.splice(queueIndex, 1);
    run.finishedAt ||= new Date().toISOString();
    if (run.sessionFile) record.sessionFile = run.sessionFile;
    try {
      this.records.save(record);
    } catch (error) {
      run.status = "failed";
      run.error = {
        kind: "unknown_failure",
        message: `持久化已结束的运行失败：${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      if (task.abortListener && task.parentSignal) {
        task.parentSignal.removeEventListener("abort", task.abortListener);
      }
      this.activeAgents.delete(record.id);
      this.tasks.delete(task);
      this.emit(task, true);
      task.resolve(run);
      // 在排队任务可以启动之前，先让共享 abort 信号的所有监听器运行完。
      queueMicrotask(() => this.schedule());
    }
  }

  private emit(task: QueueTask, force = false): void {
    if (task.updateTimer) {
      clearTimeout(task.updateTimer);
      task.updateTimer = undefined;
    }
    const callback = task.request.onUpdate;
    if (!callback) return;
    if (!force) {
      const now = Date.now();
      const remaining = STREAM_UPDATE_INTERVAL_MS - (now - task.lastUpdate);
      if (remaining > 0) {
        task.updateTimer = setTimeout(() => {
          task.updateTimer = undefined;
          this.emit(task, true);
        }, remaining);
        task.updateTimer.unref();
        return;
      }
      task.lastUpdate = now;
    }
    try {
      callback(task.request.run);
    } catch {
      // UI 更新不得使子进程悬空失去归属，也不得破坏队列计数。
    }
  }

  async cancelAll(): Promise<void> {
    this.shuttingDown = true;
    for (const task of [...this.tasks]) this.abortTask(task);
    try {
      await this.executor.cancelAll();
    } finally {
      await Promise.all([...this.tasks].map((task) => task.promise));
    }
  }
}
