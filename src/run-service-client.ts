import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { RunServiceInput, RunServiceResult } from "./run-service-tool.ts";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export interface RunServiceClientOptions {
  endpoint: string;
  token: string;
  timeoutMs?: number;
}

export type RunServiceClientErrorCode =
  "main_unavailable" | "service_error" | "aborted";

export interface RunServiceRequestOptions {
  signal?: AbortSignal | undefined;
}

export interface RunServiceClientErrorOptions {
  status?: number;
  serverCode?: string;
  details?: unknown;
}

export class RunServiceClientError extends Error {
  readonly code: RunServiceClientErrorCode;
  readonly status?: number;
  readonly serverCode?: string;
  readonly details?: unknown;

  constructor(
    code: RunServiceClientErrorCode,
    message: string,
    options: RunServiceClientErrorOptions = {},
  ) {
    super(message);
    this.name = "RunServiceClientError";
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.serverCode !== undefined) this.serverCode = options.serverCode;
    if (options.details !== undefined) this.details = options.details;
  }
}

interface RunServiceErrorPayload {
  error?: {
    code?: unknown;
    message?: unknown;
    errors?: unknown;
    details?: unknown;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function serviceError(status: number, payload: unknown): RunServiceClientError {
  if (isRecord(payload) && isRecord(payload.error)) {
    const error = payload.error;
    const message =
      typeof error.message === "string"
        ? error.message
        : `run service 返回 HTTP ${status}`;
    const serverCode = typeof error.code === "string" ? error.code : undefined;
    const details = error.details !== undefined ? error.details : error.errors;
    return new RunServiceClientError("service_error", message, {
      status,
      ...(serverCode !== undefined ? { serverCode } : {}),
      ...(details !== undefined ? { details } : {}),
    });
  }
  return new RunServiceClientError(
    "service_error",
    `run service 返回 HTTP ${status}`,
    { status },
  );
}

function requestPath(args: RunServiceInput): {
  pathname: string;
  query?: URLSearchParams;
} {
  switch (args.action) {
    case "start":
    case "stop":
      return { pathname: `/${args.action}` };
    case "status": {
      const query = new URLSearchParams({ service: args.service });
      return { pathname: "/status", query };
    }
    case "logs": {
      const query = new URLSearchParams({ service: args.service });
      if (args.tail_lines !== undefined)
        query.set("tail_lines", String(args.tail_lines));
      if (args.tail_bytes !== undefined)
        query.set("tail_bytes", String(args.tail_bytes));
      return { pathname: "/logs", query };
    }
    case "list":
      return { pathname: "/list" };
  }
}

export class RunServiceClient {
  private readonly endpoint: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(options: RunServiceClientOptions) {
    const parsed = new URL(options.endpoint);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("run service 端点必须使用 http 或 https");
    }
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error("run service 请求超时必须为正数");
    }
  }

  request(
    args: RunServiceInput,
    options: RunServiceRequestOptions = {},
  ): Promise<RunServiceResult> {
    const signal = options.signal;
    let url: URL;
    try {
      url = new URL(this.endpoint);
    } catch (error) {
      return Promise.reject(
        new RunServiceClientError(
          "main_unavailable",
          `无效的 run service 端点：${errorMessage(error)}`,
        ),
      );
    }
    const target = requestPath(args);
    url.pathname = `${url.pathname.replace(/\/+$/, "")}${target.pathname}`;
    url.search = target.query?.toString() ?? "";
    url.hash = "";

    const method =
      args.action === "start" || args.action === "stop" ? "POST" : "GET";
    const body = method === "POST" ? JSON.stringify(args) : undefined;
    const transport = url.protocol === "https:" ? httpsRequest : httpRequest;

    return new Promise<RunServiceResult>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abortListener: (() => void) | undefined;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal && abortListener)
          signal.removeEventListener("abort", abortListener);
        callback();
      };
      const failUnavailable = (message: string, status?: number) => {
        finish(() =>
          reject(
            new RunServiceClientError("main_unavailable", message, {
              ...(status !== undefined ? { status } : {}),
            }),
          ),
        );
      };
      const failAborted = () => {
        finish(() =>
          reject(
            new RunServiceClientError("aborted", "run service 请求已被取消"),
          ),
        );
      };

      const request = transport(
        url,
        {
          method,
          agent: false,
          headers: {
            authorization: `Bearer ${this.token}`,
            accept: "application/json",
            ...(body !== undefined
              ? {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(body),
                }
              : {}),
          },
        },
        (response: IncomingMessage) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          response.on("error", (error) => {
            failUnavailable(
              `读取 run service 响应失败：${errorMessage(error)}`,
            );
          });
          response.on("end", () => {
            const status = response.statusCode ?? 0;
            let payload: unknown;
            try {
              payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              failUnavailable(
                `run service 返回 HTTP ${status}，响应不是 JSON`,
                status,
              );
              return;
            }
            if (status < 200 || status >= 300) {
              finish(() => reject(serviceError(status, payload)));
              return;
            }
            if (!isRecord(payload)) {
              failUnavailable("run service 返回了无效的 JSON 响应", status);
              return;
            }
            finish(() => resolve(payload as unknown as RunServiceResult));
          });
        },
      );

      request.on("error", (error) => {
        if (timedOut) return;
        failUnavailable(`run service 不可用：${errorMessage(error)}`);
      });

      if (signal) {
        abortListener = () => {
          failAborted();
          request.destroy();
        };
        if (signal.aborted) {
          abortListener();
          return;
        }
        signal.addEventListener("abort", abortListener, { once: true });
      }

      timer = setTimeout(() => {
        timedOut = true;
        failUnavailable(`run service 请求在 ${this.timeoutMs}ms 后超时`);
        request.destroy();
      }, this.timeoutMs);
      timer.unref();

      if (body !== undefined) request.write(body);
      request.end();
    });
  }
}
