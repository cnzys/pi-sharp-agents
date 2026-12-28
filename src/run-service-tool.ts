import { createHash } from "node:crypto";
import { Type } from "typebox";

export const RUN_SERVICE_ACTIONS = [
  "start",
  "status",
  "logs",
  "stop",
  "list",
] as const;
export const RUN_SERVICE_DEFAULT_TAIL_LINES = 200;
export const RUN_SERVICE_MAX_TAIL_LINES = 2000;
export const RUN_SERVICE_DEFAULT_TAIL_BYTES = 50 * 1024;
export const RUN_SERVICE_MAX_TAIL_BYTES = 50 * 1024;

const RunServiceName = Type.String({
  pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$",
  description: "必填服务名：字母、数字、点、下划线和连字符，以字母或数字开头",
});
const RunServiceCommand = Type.Array(Type.String({ minLength: 1 }), {
  minItems: 1,
  description: "必填可执行文件与参数；不解释 shell 语法",
});
const RunServiceEnvironment = Type.Record(Type.String(), Type.String(), {
  description: "可选的服务进程环境变量",
});

export const RunServiceParams = Type.Object(
  {
    action: Type.String({
      enum: [...RUN_SERVICE_ACTIONS],
      description: "必填操作：start、status、logs、stop 或 list",
    }),
    service: Type.Optional(RunServiceName),
    command: Type.Optional(RunServiceCommand),
    cwd: Type.Optional(
      Type.String({ description: "start 必填：项目根目录内的服务工作目录" }),
    ),
    env: Type.Optional(RunServiceEnvironment),
    port: Type.Optional(
      Type.Integer({
        minimum: 0,
        maximum: 65535,
        description: "start 时可选：对外通告的服务端口",
      }),
    ),
    tail_lines: Type.Optional(
      Type.Integer({
        minimum: 0,
        maximum: RUN_SERVICE_MAX_TAIL_LINES,
        description: "可选的日志行数上限；默认 200",
      }),
    ),
    tail_bytes: Type.Optional(
      Type.Integer({
        minimum: 0,
        maximum: RUN_SERVICE_MAX_TAIL_BYTES,
        description: "可选的日志字节上限；默认 51200",
      }),
    ),
  },
  { additionalProperties: false },
);

const SERVICE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LAUNCH_FIELDS = ["command", "cwd", "env", "port"] as const;
const COMMON_FIELDS = new Set<string>(["action", "service"]);
const ACTION_FIELDS: Record<RunServiceAction, ReadonlySet<string>> = {
  start: new Set([...COMMON_FIELDS, ...LAUNCH_FIELDS]),
  status: new Set(COMMON_FIELDS),
  logs: new Set([...COMMON_FIELDS, "tail_lines", "tail_bytes"]),
  stop: new Set(COMMON_FIELDS),
  list: new Set(["action"]),
};

export type RunServiceAction = (typeof RUN_SERVICE_ACTIONS)[number];
export type RunServiceEnvironment = Record<string, string>;

export interface RunServiceStartInput {
  action: "start";
  service: string;
  command: string[];
  cwd: string;
  env?: RunServiceEnvironment;
  port?: number;
}

export interface RunServiceStatusInput {
  action: "status";
  service: string;
}

export interface RunServiceLogsInput {
  action: "logs";
  service: string;
  tail_lines?: number;
  tail_bytes?: number;
}

export interface RunServiceStopInput {
  action: "stop";
  service: string;
}

export interface RunServiceListInput {
  action: "list";
}

export type RunServiceInput =
  | RunServiceStartInput
  | RunServiceStatusInput
  | RunServiceLogsInput
  | RunServiceStopInput
  | RunServiceListInput;

export interface NormalizedRunServiceLogsInput extends RunServiceLogsInput {
  tail_lines: number;
  tail_bytes: number;
}

export type NormalizedRunServiceInput =
  | RunServiceStartInput
  | RunServiceStatusInput
  | NormalizedRunServiceLogsInput
  | RunServiceStopInput
  | RunServiceListInput;
export type RunServiceToolInput = NormalizedRunServiceInput;

export interface NormalizedLaunchSpec {
  service: string;
  command: string[];
  cwd: string;
  env: RunServiceEnvironment;
  port?: number;
}

export type LaunchSpecInput = Omit<RunServiceStartInput, "action">;

export type RunServiceValidationErrorCode =
  "invalid_type" | "required" | "invalid_value" | "unexpected_field";

export interface RunServiceValidationIssue {
  path: string;
  code: RunServiceValidationErrorCode;
  message: string;
}

export type RunServiceValidationResult =
  | { ok: true; input: NormalizedRunServiceInput }
  | { ok: false; errors: RunServiceValidationIssue[] };

export type RunServiceServiceStatus =
  "starting" | "running" | "stopping" | "stopped" | "failed";
export type RunServiceStatus = RunServiceServiceStatus | "unknown";

export interface RunServiceSummary {
  service: string;
  status: RunServiceServiceStatus;
  pid?: number;
  port?: number;
  startedAt?: string;
  exitCode?: number | null;
  message?: string;
}

export interface RunServiceFailure {
  action: RunServiceAction;
  service?: string;
  status: "failed" | "unknown";
  code: string;
  message: string;
  errors?: RunServiceValidationIssue[];
}

export type RunServiceResult =
  | RunServiceFailure
  | {
      action: "start";
      service: string;
      status: "starting" | "running" | "failed";
      pid?: number;
      port?: number;
      launchHash?: string;
      message?: string;
    }
  | ({ action: "status"; service: string } & RunServiceSummary)
  | { action: "logs"; service: string; output: string; truncated?: boolean }
  | {
      action: "stop";
      service: string;
      status: "stopping" | "stopped" | "failed" | "unknown";
      message?: string;
    }
  | { action: "list"; services: RunServiceSummary[] };

export class RunServiceValidationError extends Error {
  readonly code = "invalid_run_service_arguments";
  readonly errors: RunServiceValidationIssue[];

  constructor(errors: RunServiceValidationIssue[]) {
    super(formatRunServiceValidationErrors(errors));
    this.name = "RunServiceValidationError";
    this.errors = errors;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAction(value: unknown): value is RunServiceAction {
  return (
    typeof value === "string" &&
    (RUN_SERVICE_ACTIONS as readonly string[]).includes(value)
  );
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function error(
  path: string,
  code: RunServiceValidationErrorCode,
  message: string,
): RunServiceValidationIssue {
  return { path, code, message };
}

function requiredField(
  errors: RunServiceValidationIssue[],
  input: Record<string, unknown>,
  field: string,
): void {
  if (!hasOwn(input, field))
    errors.push(error(field, "required", `${field} 为必填项`));
}

function validateService(
  input: Record<string, unknown>,
  errors: RunServiceValidationIssue[],
): void {
  if (!hasOwn(input, "service")) {
    errors.push(error("service", "required", "service 为必填项"));
    return;
  }
  const service = input.service;
  if (typeof service !== "string") {
    errors.push(error("service", "invalid_type", "service 必须是字符串"));
    return;
  }
  if (!SERVICE_PATTERN.test(service)) {
    errors.push(
      error(
        "service",
        "invalid_value",
        "service 必须匹配 ^[A-Za-z0-9][A-Za-z0-9._-]*$",
      ),
    );
  }
}

function validateStart(
  input: Record<string, unknown>,
  errors: RunServiceValidationIssue[],
): void {
  validateService(input, errors);
  requiredField(errors, input, "command");
  requiredField(errors, input, "cwd");

  if (hasOwn(input, "command")) {
    const command = input.command;
    if (!Array.isArray(command)) {
      errors.push(
        error("command", "invalid_type", "command 必须是非空字符串数组"),
      );
    } else {
      for (const [index, argument] of command.entries()) {
        if (typeof argument !== "string" || argument.trim().length === 0) {
          errors.push(
            error(
              `command[${index}]`,
              "invalid_value",
              "command 只能包含非空字符串",
            ),
          );
        }
      }
      if (command.length === 0) {
        errors.push(
          error("command", "invalid_value", "command 至少包含一个非空字符串"),
        );
      }
    }
  }

  if (hasOwn(input, "cwd") && typeof input.cwd !== "string") {
    errors.push(error("cwd", "invalid_type", "cwd 必须是字符串"));
  }

  if (hasOwn(input, "env")) {
    const env = input.env;
    if (!isRecord(env)) {
      errors.push(error("env", "invalid_type", "env 必须是值为字符串的对象"));
    } else {
      for (const [key, value] of Object.entries(env)) {
        if (typeof value !== "string") {
          errors.push(
            error(`env.${key}`, "invalid_type", `env.${key} 必须是字符串`),
          );
        }
      }
    }
  }

  if (hasOwn(input, "port")) {
    const port = input.port;
    if (
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port < 0 ||
      port > 65535
    ) {
      errors.push(
        error("port", "invalid_value", "port 必须是 0..65535 范围内的整数"),
      );
    }
  }
}

function validateLogTail(
  input: Record<string, unknown>,
  errors: RunServiceValidationIssue[],
): void {
  if (hasOwn(input, "tail_lines")) {
    const tailLines = input.tail_lines;
    if (
      typeof tailLines !== "number" ||
      !Number.isInteger(tailLines) ||
      tailLines < 0 ||
      tailLines > RUN_SERVICE_MAX_TAIL_LINES
    ) {
      errors.push(
        error(
          "tail_lines",
          "invalid_value",
          `tail_lines 必须是 0..${RUN_SERVICE_MAX_TAIL_LINES} 范围内的整数`,
        ),
      );
    }
  }
  if (hasOwn(input, "tail_bytes")) {
    const tailBytes = input.tail_bytes;
    if (
      typeof tailBytes !== "number" ||
      !Number.isInteger(tailBytes) ||
      tailBytes < 0 ||
      tailBytes > RUN_SERVICE_MAX_TAIL_BYTES
    ) {
      errors.push(
        error(
          "tail_bytes",
          "invalid_value",
          `tail_bytes 必须是 0..${RUN_SERVICE_MAX_TAIL_BYTES} 范围内的整数`,
        ),
      );
    }
  }
}

function normalizedStart(input: Record<string, unknown>): RunServiceStartInput {
  const normalized: RunServiceStartInput = {
    action: "start",
    service: input.service as string,
    command: [...(input.command as string[])],
    cwd: input.cwd as string,
  };
  if (hasOwn(input, "env"))
    normalized.env = { ...(input.env as RunServiceEnvironment) };
  if (hasOwn(input, "port")) normalized.port = input.port as number;
  return normalized;
}

function normalizedLogs(
  input: Record<string, unknown>,
): NormalizedRunServiceLogsInput {
  return {
    action: "logs",
    service: input.service as string,
    tail_lines:
      (input.tail_lines as number | undefined) ??
      RUN_SERVICE_DEFAULT_TAIL_LINES,
    tail_bytes:
      (input.tail_bytes as number | undefined) ??
      RUN_SERVICE_DEFAULT_TAIL_BYTES,
  };
}

/** 校验不可信的工具参数且不抛异常，并应用日志尾部的默认值。 */
export function validateRunServiceArguments(
  value: unknown,
): RunServiceValidationResult {
  if (!isRecord(value)) {
    return {
      ok: false,
      errors: [error("$", "invalid_type", "run_service 参数必须是对象")],
    };
  }
  if (!hasOwn(value, "action")) {
    return {
      ok: false,
      errors: [error("action", "required", "action 为必填项")],
    };
  }
  if (!isAction(value.action)) {
    return {
      ok: false,
      errors: [
        error(
          "action",
          "invalid_value",
          `action 必须是以下之一：${RUN_SERVICE_ACTIONS.join(", ")}`,
        ),
      ],
    };
  }

  const action = value.action;
  const errors: RunServiceValidationIssue[] = [];
  const allowedFields = ACTION_FIELDS[action];
  for (const field of Object.keys(value)) {
    if (!allowedFields.has(field)) {
      const launchField = (LAUNCH_FIELDS as readonly string[]).includes(field);
      const message =
        launchField && action !== "start"
          ? `${field} 是启动参数，仅对 action=start 有效`
          : `${field} 对 action=${action} 无效`;
      errors.push(error(field, "unexpected_field", message));
    }
  }

  if (action === "start") validateStart(value, errors);
  else if (action === "logs") {
    validateService(value, errors);
    validateLogTail(value, errors);
  } else if (action === "list") {
    // list 没有 service 或启动相关字段。
  } else validateService(value, errors);

  if (errors.length > 0) return { ok: false, errors };
  if (action === "start") return { ok: true, input: normalizedStart(value) };
  if (action === "logs") return { ok: true, input: normalizedLogs(value) };
  if (action === "status")
    return { ok: true, input: { action, service: value.service as string } };
  if (action === "stop")
    return { ok: true, input: { action, service: value.service as string } };
  return { ok: true, input: { action: "list" } };
}

export function formatRunServiceValidationErrors(
  errors: RunServiceValidationIssue[],
): string {
  return errors.map((item) => `${item.path}: ${item.message}`).join("; ");
}

/** 供偏好异常而非结构化失败的调用方使用的解析入口。 */
export function parseRunServiceArguments(
  value: unknown,
): NormalizedRunServiceInput {
  const result = validateRunServiceArguments(value);
  if (!result.ok) throw new RunServiceValidationError(result.errors);
  return result.input;
}

/** 返回与输入不共享引用的独立启动规格，环境变量键顺序确定。 */
export function normalizeLaunchSpec(
  input: LaunchSpecInput,
): NormalizedLaunchSpec {
  const env = Object.fromEntries(
    Object.entries(input.env ?? {}).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  );
  const spec: NormalizedLaunchSpec = {
    service: input.service,
    command: [...input.command],
    cwd: input.cwd,
    env,
  };
  if (input.port !== undefined) spec.port = input.port;
  return spec;
}

/** 对归一化后的启动身份做哈希；等价的环境映射产生相同的摘要。 */
export function launchSpecHash(
  input: RunServiceStartInput | NormalizedLaunchSpec,
): string {
  const normalized = normalizeLaunchSpec(input);
  return createHash("sha256")
    .update(JSON.stringify(normalized), "utf8")
    .digest("hex");
}

function formatServiceSummary(summary: RunServiceSummary): string[] {
  return [
    `service: ${summary.service}`,
    `status: ${summary.status}`,
    ...(summary.pid !== undefined ? [`pid: ${summary.pid}`] : []),
    ...(summary.port !== undefined ? [`port: ${summary.port}`] : []),
    ...(summary.startedAt !== undefined
      ? [`started_at: ${summary.startedAt}`]
      : []),
    ...(summary.exitCode !== undefined && summary.exitCode !== null
      ? [`exit_code: ${summary.exitCode}`]
      : []),
    ...(summary.message !== undefined ? [`message: ${summary.message}`] : []),
  ];
}

/** 为 run_service 结果生成稳定、可供模型阅读的文本。 */
export function formatRunServiceResult(result: RunServiceResult): string {
  if ("code" in result) {
    const lines = [`### run_service ${result.action} · ${result.status}`];
    if (result.service !== undefined) lines.push(`service: ${result.service}`);
    lines.push(`code: ${result.code}`, `message: ${result.message}`);
    if (result.errors !== undefined && result.errors.length > 0) {
      lines.push(`errors: ${formatRunServiceValidationErrors(result.errors)}`);
    }
    return lines.join("\n");
  }
  if (result.action === "logs") {
    const header = [`### run_service logs · ${result.service}`].join("\n");
    const output = result.output || "（无输出）";
    const notice = result.truncated === true ? "\n\n[输出已截断。]" : "";
    return `${header}\n\n${output}${notice}`;
  }
  if (result.action === "list") {
    const header = "### run_service list";
    if (result.services.length === 0) return `${header}\n\n（无服务）`;
    const services = [...result.services]
      .sort((left, right) =>
        left.service < right.service
          ? -1
          : left.service > right.service
            ? 1
            : 0,
      )
      .map((service) => `- ${formatServiceSummary(service).join(" · ")}`);
    return `${header}\n\n${services.join("\n")}`;
  }
  const lines = [`### run_service ${result.action} · ${result.status}`];
  if (result.action === "status")
    lines.push(...formatServiceSummary(result).slice(1));
  else {
    lines.push(`service: ${result.service}`);
    if (result.action === "start") {
      if (result.pid !== undefined) lines.push(`pid: ${result.pid}`);
      if (result.port !== undefined) lines.push(`port: ${result.port}`);
      if (result.launchHash !== undefined)
        lines.push(`launch_hash: ${result.launchHash}`);
    }
    if (result.message !== undefined) lines.push(`message: ${result.message}`);
  }
  return lines.join("\n");
}
