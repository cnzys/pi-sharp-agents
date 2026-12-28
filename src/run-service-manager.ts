import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import {
  launchSpecHash,
  validateRunServiceArguments,
  type RunServiceAction,
  type RunServiceLogsInput,
  type RunServiceStartInput,
  type RunServiceSummary,
  type RunServiceValidationIssue,
} from "./run-service-tool.ts";

const RUN_SERVICE_ENDPOINT_ENV = "PI_SHARP_AGENTS_RUN_SERVICE_ENDPOINT";
const RUN_SERVICE_TOKEN_ENV = "PI_SHARP_AGENTS_RUN_SERVICE_TOKEN";
const STOP_GRACE_MS = 1000;
const DEFAULT_STOP_ALL_TIMEOUT_MS = 3000;
const MAX_STOP_ALL_TIMEOUT_MS = 30000;

export interface RunServiceManagerOptions {
  projectRoot: string;
  trustedProject: boolean;
  sessionId: string;
  /** 可在测试中注入的平台覆盖项；默认为 process.platform。 */
  platform?: NodeJS.Platform | undefined;
}

export type RunServiceTaskStatus =
  "starting" | "running" | "stopping" | "stopped" | "failed";

export type RunServiceManagerErrorCode =
  | "project_untrusted"
  | "invalid_arguments"
  | "invalid_cwd"
  | "service_conflict"
  | "stop_in_progress"
  | "not_found"
  | "spawn_failed"
  | "runtime_path_escape"
  | "io_error"
  | "shutting_down"
  | "start_cancelled";

export interface RunServiceManagerFailure {
  action: RunServiceAction;
  service?: string;
  status: "failed" | "unknown";
  code: RunServiceManagerErrorCode;
  message: string;
  errors?: RunServiceValidationIssue[];
}

export interface RunServiceTaskSummary extends Omit<
  RunServiceSummary,
  "status" | "startedAt"
> {
  status: RunServiceTaskStatus;
  startedAt: string;
  finishedAt?: string;
  taskId: string;
  launchSpecHash: string;
  stdoutPath: string;
  stderrPath: string;
}

export interface RunServiceStartResult {
  action: "start";
  service: string;
  status: "starting" | "running";
  taskId: string;
  pid?: number;
  port?: number;
  launchHash: string;
  stdoutPath: string;
  stderrPath: string;
  message?: string;
}

export interface RunServiceLogsResult {
  action: "logs";
  service: string;
  taskId: string;
  output: string;
  stdout: string;
  stderr: string;
  stdoutPath: string;
  stderrPath: string;
  truncated: boolean;
}

export interface RunServiceStopResult {
  action: "stop";
  service: string;
  status: "stopping" | "stopped" | "failed" | "unknown";
  taskId?: string;
  message?: string;
}

export interface RunServiceListResult {
  action: "list";
  services: RunServiceTaskSummary[];
}

export type RunServiceStatusResult =
  | ({ action: "status"; service: string } & RunServiceTaskSummary)
  | RunServiceManagerFailure;
export type RunServiceManagerStartResult =
  RunServiceStartResult | RunServiceManagerFailure;
export type RunServiceManagerLogsResult =
  RunServiceLogsResult | RunServiceManagerFailure;
export type RunServiceManagerStopResult =
  RunServiceStopResult | RunServiceManagerFailure;
export type RunServiceManagerListResult =
  RunServiceListResult | RunServiceManagerFailure;
export type RunServiceLogsOptions = Pick<
  RunServiceLogsInput,
  "tail_lines" | "tail_bytes"
>;

interface RunServiceTask {
  service: string;
  taskId: string;
  launchSpecHash: string;
  command: string[];
  cwd: string;
  envKeys: string[];
  port?: number;
  directory: string;
  metaPath: string;
  stdoutPath: string;
  stderrPath: string;
  status: RunServiceTaskStatus;
  startedAt: string;
  finishedAt?: string;
  pid?: number;
  processGroupId?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  message?: string;
  error?: string;
  child?: ChildProcess | undefined;
  stdoutFd?: FileHandle | undefined;
  stderrFd?: FileHandle | undefined;
  spawnListener?: (() => void) | undefined;
  exitListener?:
    ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
  closeListener?:
    ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
  errorListener?: ((error: Error) => void) | undefined;
  killTimer?: ReturnType<typeof setTimeout> | undefined;
  stopRequested: boolean;
  exited: boolean;
  closed: boolean;
  closedPromise: Promise<void>;
  resolveClosed: () => void;
  cleanupDone: boolean;
  cleanupPromise: Promise<void>;
  resolveCleanup: () => void;
  metaWrite: Promise<void>;
}

interface LogTail {
  text: string;
  truncated: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error))
    return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function safeSessionId(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128);
  return safe.length > 0 && safe !== "." && safe !== ".." ? safe : "session";
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function activeStatus(status: RunServiceTaskStatus): boolean {
  return status === "starting" || status === "running" || status === "stopping";
}

function taskSummary(task: RunServiceTask): RunServiceTaskSummary {
  return {
    service: task.service,
    status: task.status,
    taskId: task.taskId,
    launchSpecHash: task.launchSpecHash,
    startedAt: task.startedAt,
    stdoutPath: task.stdoutPath,
    stderrPath: task.stderrPath,
    ...(task.pid !== undefined ? { pid: task.pid } : {}),
    ...(task.port !== undefined ? { port: task.port } : {}),
    ...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(task.message !== undefined ? { message: task.message } : {}),
  };
}

function metaFor(task: RunServiceTask): Record<string, unknown> {
  return {
    version: 1,
    service: task.service,
    taskId: task.taskId,
    launchSpecHash: task.launchSpecHash,
    command: task.command,
    cwd: task.cwd,
    envKeys: task.envKeys,
    status: task.status,
    startedAt: task.startedAt,
    stdoutPath: task.stdoutPath,
    stderrPath: task.stderrPath,
    ...(task.port !== undefined ? { port: task.port } : {}),
    ...(task.pid !== undefined ? { pid: task.pid } : {}),
    ...(task.processGroupId !== undefined
      ? { processGroupId: task.processGroupId }
      : {}),
    ...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(task.signal !== undefined ? { signal: task.signal } : {}),
    ...(task.message !== undefined ? { message: task.message } : {}),
    ...(task.error !== undefined ? { error: task.error } : {}),
  };
}

function tailUtf8(
  buffer: Buffer,
  maximumBytes: number,
): { buffer: Buffer; truncated: boolean } {
  if (maximumBytes <= 0)
    return { buffer: Buffer.alloc(0), truncated: buffer.length > 0 };
  const start = Math.max(0, buffer.length - maximumBytes);
  let contentStart = start;
  // 字节预算可能从某个码点中间开始；丢弃其后续字节。
  while (
    contentStart < buffer.length &&
    (buffer[contentStart]! & 0xc0) === 0x80
  )
    contentStart++;
  return {
    buffer: buffer.subarray(contentStart),
    truncated: start > 0 || contentStart > start,
  };
}

function tailLines(
  text: string,
  maximumLines: number,
): { text: string; truncated: boolean } {
  if (maximumLines <= 0) return { text: "", truncated: text.length > 0 };
  const parts = text.split("\n");
  const endsWithNewline = parts[parts.length - 1] === "";
  if (endsWithNewline) parts.pop();
  if (parts.length <= maximumLines) {
    return {
      text:
        endsWithNewline && parts.length > 0
          ? `${parts.join("\n")}\n`
          : parts.join("\n"),
      truncated: false,
    };
  }
  const selected = parts.slice(-maximumLines).join("\n");
  return {
    text: endsWithNewline ? `${selected}\n` : selected,
    truncated: true,
  };
}

function limitLogText(
  text: string,
  maximumBytes: number,
  maximumLines: number,
): { text: string; truncated: boolean } {
  const bytes = tailUtf8(Buffer.from(text, "utf8"), maximumBytes);
  const lines = tailLines(bytes.buffer.toString("utf8"), maximumLines);
  return { text: lines.text, truncated: bytes.truncated || lines.truncated };
}

async function readLogTail(
  filePath: string,
  maximumBytes: number,
  maximumLines: number,
): Promise<LogTail> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    if (!info.isFile()) return { text: "", truncated: false };
    if (maximumBytes === 0 || info.size === 0)
      return { text: "", truncated: info.size > 0 };
    const length = Math.min(info.size, maximumBytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(
      buffer,
      0,
      length,
      info.size - length,
    );
    const bytes = tailUtf8(buffer.subarray(0, bytesRead), maximumBytes);
    const lines = tailLines(bytes.buffer.toString("utf8"), maximumLines);
    return {
      text: lines.text,
      truncated: info.size > length || bytes.truncated || lines.truncated,
    };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { text: "", truncated: false };
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function closeParentFds(task: RunServiceTask): Promise<void> {
  const handles = [task.stdoutFd, task.stderrFd];
  task.stdoutFd = undefined;
  task.stderrFd = undefined;
  await Promise.all(handles.map((handle) => handle?.close().catch(() => {})));
}

/** 负责管理一个受信任项目/会话的长期运行服务进程。 */
export class RunServiceManager {
  private readonly projectRoot: string;
  private readonly sessionId: string;
  private readonly platform: NodeJS.Platform;
  private readonly tasks = new Map<string, RunServiceTask>();
  private readonly startQueues = new Map<string, Promise<void>>();
  private readonly pendingStarts = new Set<Promise<void>>();
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | undefined;

  constructor(private readonly options: RunServiceManagerOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.sessionId = safeSessionId(options.sessionId);
    this.platform = options.platform ?? process.platform;
  }

  async start(
    input: RunServiceStartInput,
  ): Promise<RunServiceManagerStartResult> {
    if (this.shuttingDown) {
      return this.failure(
        "start",
        typeof input?.service === "string" ? input.service : undefined,
        "shutting_down",
        "run service 管理器正在关闭",
      );
    }
    if (this.options.trustedProject !== true) {
      return this.failure(
        "start",
        typeof input?.service === "string" ? input.service : undefined,
        "project_untrusted",
        "启动 run service 需要可信项目",
      );
    }
    const validated = validateRunServiceArguments(input);
    if (!validated.ok) {
      return this.failure(
        "start",
        typeof input?.service === "string" ? input.service : undefined,
        "invalid_arguments",
        "无效的 run service start 参数",
        validated.errors,
      );
    }
    if (validated.input.action !== "start")
      return this.failure(
        "start",
        undefined,
        "invalid_arguments",
        "需要 start 参数",
      );
    const startInput = validated.input;

    const previous =
      this.startQueues.get(startInput.service) ?? Promise.resolve();
    const result = previous.then(() => this.startSerialized(startInput));
    const queueTail = result.then(
      () => undefined,
      () => undefined,
    );
    const pending = result.then(
      () => undefined,
      () => undefined,
    );
    this.pendingStarts.add(pending);
    void pending.then(() => this.pendingStarts.delete(pending));
    this.startQueues.set(startInput.service, queueTail);
    try {
      return await result;
    } finally {
      if (this.startQueues.get(startInput.service) === queueTail)
        this.startQueues.delete(startInput.service);
    }
  }

  async status(service: string): Promise<RunServiceStatusResult> {
    const validated = this.validateService("status", service);
    if (validated) return validated;
    const task = this.tasks.get(service);
    if (!task)
      return this.failure(
        "status",
        service,
        "not_found",
        `本会话中不存在名为 "${service}" 的 run service`,
      );
    return { action: "status", ...taskSummary(task), service };
  }

  async logs(
    service: string,
    options: RunServiceLogsOptions = {},
  ): Promise<RunServiceManagerLogsResult> {
    const validated = validateRunServiceArguments({
      action: "logs",
      service,
      ...options,
    });
    if (!validated.ok || validated.input.action !== "logs") {
      return this.failure(
        "logs",
        service,
        "invalid_arguments",
        "无效的 run service logs 参数",
        validated.ok ? undefined : validated.errors,
      );
    }
    const limits = validated.input;
    const task = this.tasks.get(service);
    if (!task)
      return this.failure(
        "logs",
        service,
        "not_found",
        `本会话中不存在名为 "${service}" 的 run service`,
      );
    try {
      const [stdoutTail, stderrTail] = await Promise.all([
        readLogTail(task.stdoutPath, limits.tail_bytes, limits.tail_lines),
        readLogTail(task.stderrPath, limits.tail_bytes, limits.tail_lines),
      ]);
      const separator =
        stdoutTail.text.length > 0 &&
        stderrTail.text.length > 0 &&
        !stdoutTail.text.endsWith("\n")
          ? "\n"
          : "";
      const combined = limitLogText(
        `${stdoutTail.text}${separator}${stderrTail.text}`,
        limits.tail_bytes,
        limits.tail_lines,
      );
      return {
        action: "logs",
        service,
        taskId: task.taskId,
        output: combined.text,
        stdout: stdoutTail.text,
        stderr: stderrTail.text,
        stdoutPath: task.stdoutPath,
        stderrPath: task.stderrPath,
        truncated:
          stdoutTail.truncated || stderrTail.truncated || combined.truncated,
      };
    } catch (error) {
      return this.failure(
        "logs",
        service,
        "io_error",
        `读取 run service 日志失败：${errorMessage(error)}`,
      );
    }
  }

  async stop(service: string): Promise<RunServiceManagerStopResult> {
    const validated = this.validateService("stop", service);
    if (validated) return validated;
    const task = this.tasks.get(service);
    if (!task)
      return {
        action: "stop",
        service,
        status: "unknown",
        message: `本会话中不存在名为 "${service}" 的 run service`,
      };
    if (
      task.closed &&
      (task.status === "stopped" || task.status === "failed")
    ) {
      return {
        action: "stop",
        service,
        status: task.status,
        taskId: task.taskId,
        ...(task.message !== undefined ? { message: task.message } : {}),
      };
    }
    if (task.status === "stopping" || task.stopRequested) {
      return {
        action: "stop",
        service,
        status: "stopping",
        taskId: task.taskId,
        message: task.message ?? "服务已在停止中",
      };
    }

    task.stopRequested = true;
    task.status = "stopping";
    task.message = "已请求停止服务";
    this.persistMeta(task);
    if (task.pid !== undefined) {
      this.terminate(task);
    } else {
      // 停止可能与服务准备过程竞争；启动路径会在 spawn 前检查 stopRequested。
      this.finishTask(task, "stopped", "服务已停止");
    }
    return {
      action: "stop",
      service,
      status: task.status,
      taskId: task.taskId,
      message: task.message,
    };
  }

  async list(): Promise<RunServiceManagerListResult> {
    return {
      action: "list",
      services: [...this.tasks.values()]
        .sort((left, right) => left.service.localeCompare(right.service))
        .map(taskSummary),
    };
  }

  stopAll(timeoutMs = DEFAULT_STOP_ALL_TIMEOUT_MS): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    const timeout = Number.isFinite(timeoutMs)
      ? Math.min(MAX_STOP_ALL_TIMEOUT_MS, Math.max(0, Math.floor(timeoutMs)))
      : DEFAULT_STOP_ALL_TIMEOUT_MS;
    this.shutdownPromise = this.stopAllInternal(Date.now() + timeout);
    return this.shutdownPromise;
  }

  private async stopAllInternal(deadlineAt: number): Promise<void> {
    // 已在等待 realpath/stat 的启动必须在任务快照前结束。
    if (this.pendingStarts.size > 0)
      await this.waitBounded(Promise.all([...this.pendingStarts]), deadlineAt);
    const tasks = [...this.tasks.values()].filter(
      (task) =>
        (!task.closed && activeStatus(task.status)) || !task.cleanupDone,
    );
    for (const task of tasks) void this.stop(task.service);
    if (tasks.length === 0 || Date.now() >= deadlineAt) return;
    await this.waitBounded(
      Promise.all(
        tasks.map((task) =>
          Promise.all([task.closedPromise, task.cleanupPromise]),
        ),
      ),
      deadlineAt,
    );
  }

  private async waitBounded(
    promise: Promise<unknown>,
    deadlineAt: number,
  ): Promise<void> {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, remaining);
    });
    try {
      await Promise.race([promise, deadline]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async startSerialized(
    input: RunServiceStartInput,
  ): Promise<RunServiceManagerStartResult> {
    if (this.shuttingDown)
      return this.failure(
        "start",
        input.service,
        "shutting_down",
        "run service 管理器正在关闭",
      );
    const existing = this.tasks.get(input.service);
    if (existing && activeStatus(existing.status)) {
      if (existing.status === "stopping") {
        return this.failure(
          "start",
          input.service,
          "stop_in_progress",
          `服务 "${input.service}" 正在停止`,
        );
      }
      if (existing.launchSpecHash === launchSpecHash(input))
        return this.startResult(existing);
      return this.failure(
        "start",
        input.service,
        "service_conflict",
        `服务 "${input.service}" 已在运行，但启动规格不同`,
      );
    }

    let root: string;
    let cwd: string;
    try {
      root = await this.realProjectRoot();
      cwd = await this.realCwd(root, input.cwd);
    } catch (error) {
      return this.failure(
        "start",
        input.service,
        "invalid_cwd",
        errorMessage(error),
      );
    }
    if (this.shuttingDown)
      return this.failure(
        "start",
        input.service,
        "shutting_down",
        "run service 管理器正在关闭",
      );

    const hash = launchSpecHash(input);
    const taskId = randomUUID();
    const directory = path.join(
      root,
      ".tmp",
      "run-services",
      this.sessionId,
      input.service,
      taskId,
    );
    let task: RunServiceTask | undefined;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const realDirectory = await realpath(directory);
      if (!isWithinRoot(root, realDirectory)) {
        return this.failure(
          "start",
          input.service,
          "runtime_path_escape",
          "run service 运行时目录超出了项目根目录",
        );
      }
      if (this.shuttingDown)
        return this.failure(
          "start",
          input.service,
          "shutting_down",
          "run service 管理器正在关闭",
        );
      let resolveClosed!: () => void;
      const closedPromise = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      let resolveCleanup!: () => void;
      const cleanupPromise = new Promise<void>((resolve) => {
        resolveCleanup = resolve;
      });
      task = {
        service: input.service,
        taskId,
        launchSpecHash: hash,
        command: [...input.command],
        cwd,
        envKeys: Object.keys(input.env ?? {}).sort(),
        status: "starting",
        startedAt: new Date().toISOString(),
        directory: realDirectory,
        metaPath: path.join(realDirectory, "meta.json"),
        stdoutPath: path.join(realDirectory, "stdout.log"),
        stderrPath: path.join(realDirectory, "stderr.log"),
        stopRequested: false,
        exited: false,
        closed: false,
        closedPromise,
        resolveClosed,
        cleanupDone: false,
        cleanupPromise,
        resolveCleanup,
        metaWrite: Promise.resolve(),
        ...(input.port !== undefined ? { port: input.port } : {}),
      };
      this.tasks.set(input.service, task);
      const [stdoutFd, stderrFd] = await Promise.all([
        open(task.stdoutPath, "w", 0o600),
        open(task.stderrPath, "w", 0o600),
      ]);
      task.stdoutFd = stdoutFd;
      task.stderrFd = stderrFd;
      if (task.stopRequested || this.shuttingDown) return this.abortStart(task);
      await this.queueMetaWrite(task);
      if (task.stopRequested || this.shuttingDown) return this.abortStart(task);
    } catch (error) {
      if (this.shuttingDown) {
        return task
          ? this.abortStart(task)
          : this.failure(
              "start",
              input.service,
              "shutting_down",
              "run service 管理器正在关闭",
            );
      }
      if (task?.stopRequested) return this.abortStart(task);
      if (task) {
        task.status = "failed";
        task.message = `准备 run service 失败：${errorMessage(error)}`;
        task.error = task.message;
        task.finishedAt = new Date().toISOString();
        await closeParentFds(task);
        this.finishTask(task, "failed", task.message);
      }
      return this.failure(
        "start",
        input.service,
        "io_error",
        `准备 run service 失败：${errorMessage(error)}`,
      );
    }

    if (task.stopRequested || this.shuttingDown) return this.abortStart(task);
    const env: NodeJS.ProcessEnv = { ...process.env, ...input.env };
    for (const key of Object.keys(env)) {
      if (
        key.toLowerCase() === RUN_SERVICE_ENDPOINT_ENV.toLowerCase() ||
        key.toLowerCase() === RUN_SERVICE_TOKEN_ENV.toLowerCase()
      )
        delete env[key];
    }
    try {
      const child = spawn(input.command[0]!, input.command.slice(1), {
        cwd,
        env,
        shell: false,
        detached: this.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", task.stdoutFd!.fd, task.stderrFd!.fd],
      });
      task.child = child;
      if (child.pid !== undefined) {
        task.pid = child.pid;
        if (process.platform !== "win32") task.processGroupId = child.pid;
      }
      task.spawnListener = () => {
        if (task.closed || task.stopRequested) return;
        task.status = "running";
        this.persistMeta(task);
      };
      task.exitListener = (code, signal) => this.onExit(task, code, signal);
      task.closeListener = (code, signal) => this.onClose(task, code, signal);
      task.errorListener = (error) => this.onError(task, error);
      child.once("spawn", task.spawnListener);
      child.once("exit", task.exitListener);
      child.once("close", task.closeListener);
      child.once("error", task.errorListener);
      child.unref();
      this.persistMeta(task);
      return this.startResult(task);
    } catch (error) {
      task.message = `启动 run service 进程失败：${errorMessage(error)}`;
      task.error = task.message;
      this.finishTask(task, "failed", task.message);
      return this.failure("start", input.service, "spawn_failed", task.message);
    } finally {
      await closeParentFds(task);
    }
  }

  private async realProjectRoot(): Promise<string> {
    try {
      const root = await realpath(this.projectRoot);
      if (!(await stat(root)).isDirectory())
        throw new Error("项目根目录不是目录");
      return root;
    } catch (error) {
      throw new Error(
        `无效的项目根目录 "${this.projectRoot}"：${errorMessage(error)}`,
      );
    }
  }

  private async realCwd(root: string, cwd: string): Promise<string> {
    try {
      const resolved = await realpath(path.resolve(root, cwd));
      if (!isWithinRoot(root, resolved))
        throw new Error("cwd 必须保持在项目根目录内");
      if (!(await stat(resolved)).isDirectory())
        throw new Error("cwd 必须是目录");
      return resolved;
    } catch (error) {
      throw new Error(`无效的服务 cwd "${cwd}"：${errorMessage(error)}`);
    }
  }

  private abortStart(task: RunServiceTask): Promise<RunServiceManagerFailure> {
    const code = this.shuttingDown ? "shutting_down" : "start_cancelled";
    const message = this.shuttingDown
      ? "run service 管理器正在关闭"
      : "服务启动已被 stop 取消";
    if (!task.closed) this.finishTask(task, "stopped", message);
    return closeParentFds(task).then(() =>
      this.failure("start", task.service, code, message),
    );
  }

  private startResult(task: RunServiceTask): RunServiceStartResult {
    return {
      action: "start",
      service: task.service,
      status: task.status === "running" ? "running" : "starting",
      taskId: task.taskId,
      launchHash: task.launchSpecHash,
      stdoutPath: task.stdoutPath,
      stderrPath: task.stderrPath,
      ...(task.pid !== undefined ? { pid: task.pid } : {}),
      ...(task.port !== undefined ? { port: task.port } : {}),
      ...(task.message !== undefined ? { message: task.message } : {}),
    };
  }

  private onExit(
    task: RunServiceTask,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (task.closed) return;
    task.exited = true;
    task.exitCode = code;
    task.signal = signal;
    if (task.stopRequested) {
      task.status = "stopped";
      task.message = "服务已停止";
    } else if (code === 0) {
      task.status = "stopped";
      task.message = "服务正常退出";
    } else {
      task.status = "failed";
      task.message = signal
        ? `服务被信号 ${signal} 终止`
        : `服务以退出码 ${String(code)} 退出`;
      task.error = task.message;
    }
    this.persistMeta(task);
  }

  private onClose(
    task: RunServiceTask,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (task.closed) return;
    if (!task.exited) {
      task.exitCode = code;
      task.signal = signal;
    }
    if (task.stopRequested) this.finishTask(task, "stopped", "服务已停止");
    else if (code === 0) this.finishTask(task, "stopped", "服务正常退出");
    else {
      const message = signal
        ? `服务被信号 ${signal} 终止`
        : `服务以退出码 ${String(code)} 退出`;
      task.error = message;
      this.finishTask(task, "failed", message);
    }
  }

  private onError(task: RunServiceTask, error: Error): void {
    if (task.closed) return;
    task.message = `run service 进程错误：${error.message}`;
    task.error = task.message;
    if (task.pid === undefined) this.finishTask(task, "failed", task.message);
    else this.persistMeta(task);
  }

  private terminate(task: RunServiceTask): void {
    const pid = task.pid ?? task.child?.pid;
    if (pid === undefined) return;
    if (this.platform === "win32") {
      this.terminateWindows(task, pid);
      return;
    }

    const processGroupId = task.processGroupId ?? pid;
    try {
      process.kill(-processGroupId, "SIGTERM");
    } catch (error) {
      if (errorCode(error) === "ESRCH") {
        this.finishTask(task, "stopped", "服务进程组已不存在");
        return;
      }
      task.message = `停止服务进程组失败：${errorMessage(error)}`;
      task.error = task.message;
      this.persistMeta(task);
    }
    if (!task.killTimer) {
      // 根进程可能比其子孙进程先退出；清理只需要进程组 ID。
      task.killTimer = setTimeout(() => {
        task.killTimer = undefined;
        try {
          process.kill(-processGroupId, "SIGKILL");
        } catch (error) {
          if (errorCode(error) === "ESRCH") {
            if (!task.closed)
              this.finishTask(task, "stopped", "服务进程组已不存在");
          } else {
            task.message = `终止服务进程组失败：${errorMessage(error)}`;
            task.error = task.message;
            this.persistMeta(task);
          }
        } finally {
          this.finishCleanup(task);
        }
      }, STOP_GRACE_MS);
      task.killTimer.unref?.();
    }
  }

  private terminateWindows(task: RunServiceTask, pid: number): void {
    const taskkill = path.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    let killer: ChildProcess;
    try {
      killer = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch (error) {
      this.recordTerminationFailure(
        task,
        `taskkill 失败：${errorMessage(error)}`,
      );
      this.killChildFallback(task);
      return;
    }
    let settled = false;
    const failure = (message: string) => {
      if (settled) return;
      settled = true;
      this.recordTerminationFailure(task, message);
      this.killChildFallback(task);
    };
    killer.once("error", (error) =>
      failure(`taskkill 失败：${errorMessage(error)}`),
    );
    killer.once("exit", (code) => {
      if (code === 0) settled = true;
      else failure(`taskkill 失败：退出码 ${String(code)}`);
    });
  }

  private recordTerminationFailure(
    task: RunServiceTask,
    message: string,
  ): void {
    task.message = message;
    task.error = message;
    this.persistMeta(task);
  }

  private killChildFallback(task: RunServiceTask): void {
    try {
      task.child?.kill("SIGTERM");
    } catch {
      // 子进程可能已经退出；由 onExit/onClose 推进状态机。
    }
  }

  private finishTask(
    task: RunServiceTask,
    status: "stopped" | "failed",
    message: string,
  ): void {
    if (task.closed) return;
    task.closed = true;
    task.status = status;
    task.message = message;
    if (status === "failed") task.error ??= message;
    task.finishedAt ??= new Date().toISOString();
    if (task.killTimer && task.processGroupId === undefined) {
      clearTimeout(task.killTimer);
      task.killTimer = undefined;
    }
    if (!task.killTimer) this.finishCleanup(task);
    if (task.child) {
      if (task.spawnListener)
        task.child.removeListener("spawn", task.spawnListener);
      if (task.exitListener)
        task.child.removeListener("exit", task.exitListener);
      if (task.closeListener)
        task.child.removeListener("close", task.closeListener);
      if (task.errorListener)
        task.child.removeListener("error", task.errorListener);
      task.child.unref();
    }
    task.child = undefined;
    task.spawnListener = undefined;
    task.exitListener = undefined;
    task.closeListener = undefined;
    task.errorListener = undefined;
    void closeParentFds(task);
    this.persistMeta(task);
    task.resolveClosed();
  }

  private finishCleanup(task: RunServiceTask): void {
    if (task.cleanupDone) return;
    task.cleanupDone = true;
    task.resolveCleanup();
  }

  private persistMeta(task: RunServiceTask): void {
    void this.queueMetaWrite(task).catch((error) => {
      task.message = `持久化 run service 元数据失败：${errorMessage(error)}`;
      task.error = task.message;
    });
  }

  private queueMetaWrite(task: RunServiceTask): Promise<void> {
    const write = task.metaWrite.then(() => this.writeMeta(task));
    task.metaWrite = write.catch(() => {});
    return write;
  }

  private async writeMeta(task: RunServiceTask): Promise<void> {
    const temporary = path.join(
      task.directory,
      `.meta.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(
        temporary,
        `${JSON.stringify(metaFor(task), null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      await rename(temporary, task.metaPath);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }

  private validateService(
    action: "status" | "stop",
    service: string,
  ): RunServiceManagerFailure | undefined {
    const validated = validateRunServiceArguments({ action, service });
    if (validated.ok) return undefined;
    return this.failure(
      action,
      typeof service === "string" ? service : undefined,
      "invalid_arguments",
      `无效的 run service ${action} 参数`,
      validated.errors,
    );
  }

  private failure(
    action: RunServiceAction,
    service: string | undefined,
    code: RunServiceManagerErrorCode,
    message: string,
    errors?: RunServiceValidationIssue[],
  ): RunServiceManagerFailure {
    return {
      action,
      status: code === "not_found" ? "unknown" : "failed",
      code,
      message,
      ...(service !== undefined ? { service } : {}),
      ...(errors !== undefined ? { errors } : {}),
    };
  }
}
