import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  RunServiceValidationError,
  parseRunServiceArguments,
  type RunServiceAction,
  type RunServiceLogsInput,
  type RunServiceStartInput,
} from "./run-service-tool.ts";

const HOST = "127.0.0.1";
const MAX_JSON_BODY_BYTES = 64 * 1024;
const CLOSE_TIMEOUT_MS = 1000;

export interface RunServiceManager {
  start(input: RunServiceStartInput): Promise<unknown>;
  stop(service: string): Promise<unknown>;
  status(service: string): Promise<unknown>;
  logs(
    service: string,
    options?: Pick<RunServiceLogsInput, "tail_lines" | "tail_bytes">,
  ): Promise<unknown>;
  list(): Promise<unknown>;
}

export interface RunServiceServerInfo {
  endpoint: string;
  token: string;
}

export interface RunServiceErrorPayload {
  error: {
    code: string;
    message: string;
    errors?: unknown;
  };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly errors?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasValidToken(request: IncomingMessage, token: string): boolean {
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer "))
    return false;
  const supplied = authorization.slice("Bearer ".length);
  const expected = Buffer.from(token, "utf8");
  const actual = Buffer.from(supplied, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  if (response.destroyed || response.writableEnded) return;
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

function sendError(response: ServerResponse, error: unknown): void {
  if (error instanceof HttpError) {
    sendJson(response, error.status, {
      error: {
        code: error.code,
        message: error.message,
        ...(error.errors !== undefined ? { errors: error.errors } : {}),
      },
    } satisfies RunServiceErrorPayload);
    return;
  }
  sendJson(response, 500, {
    error: {
      code: "run_service_server_error",
      message: errorMessage(error),
    },
  } satisfies RunServiceErrorPayload);
}

function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    request.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_JSON_BODY_BYTES) {
        fail(
          new HttpError(
            413,
            "request_body_too_large",
            `JSON 请求体不得超过 ${MAX_JSON_BODY_BYTES} 字节`,
          ),
        );
        request.resume();
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HttpError(400, "invalid_json", "请求体必须是合法 JSON"));
      }
    });
    request.on("error", fail);
  });
}

function withRouteAction(value: unknown, action: RunServiceAction): unknown {
  if (!isRecord(value)) return value;
  return Object.prototype.hasOwnProperty.call(value, "action")
    ? value
    : { ...value, action };
}

function queryArguments(url: URL, action: RunServiceAction): unknown {
  const value: Record<string, unknown> = {};
  for (const [key, entry] of url.searchParams) {
    if (action === "logs" && (key === "tail_lines" || key === "tail_bytes")) {
      value[key] = /^-?\d+$/.test(entry) ? Number(entry) : entry;
    } else {
      value[key] = entry;
    }
  }
  return withRouteAction(value, action);
}

function routeAction(pathname: string): RunServiceAction | undefined {
  switch (pathname) {
    case "/start":
    case "/stop":
    case "/status":
    case "/logs":
    case "/list":
      return pathname.slice(1) as RunServiceAction;
    default:
      return undefined;
  }
}

export class RunServiceServer {
  private readonly token = randomBytes(32).toString("hex");
  private server: Server | undefined;
  private info: RunServiceServerInfo | undefined;
  private listenPromise: Promise<RunServiceServerInfo> | undefined;
  private closePromise: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly manager: RunServiceManager) {}

  listen(): Promise<RunServiceServerInfo> {
    if (this.closed)
      return Promise.reject(new Error("run service 服务器已关闭"));
    if (this.info && this.server?.listening) return Promise.resolve(this.info);
    if (this.listenPromise) return this.listenPromise;

    const server = createServer((request, response) => {
      void this.handleRequest(request, response);
    });
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    this.server = server;
    this.listenPromise = new Promise<RunServiceServerInfo>(
      (resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          const address = server.address();
          if (address === null || typeof address === "string") {
            reject(new Error("run service 服务器未能绑定 TCP 端口"));
            return;
          }
          this.info = {
            endpoint: `http://${HOST}:${address.port}`,
            token: this.token,
          };
          resolve(this.info);
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(0, HOST);
      },
    );
    return this.listenPromise;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = this.closeInternal();
    return this.closePromise;
  }

  private async closeInternal(): Promise<void> {
    const pendingListen = this.listenPromise;
    if (pendingListen) {
      try {
        await pendingListen;
      } catch {
        // 失败的 listen 没有已绑定的 socket 可关。
      }
    }
    const server = this.server;
    if (!server?.listening) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        // 关闭传输层不会取消已被接受的 manager 操作。
        server.closeAllConnections();
        finish();
      }, CLOSE_TIMEOUT_MS);
      timer.unref();
      server.close(finish);
      server.closeIdleConnections();
    });
  }

  private async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      if (!hasValidToken(request, this.token)) {
        throw new HttpError(401, "unauthorized", "需要有效的 bearer token");
      }

      let url: URL;
      try {
        url = new URL(request.url ?? "/", "http://localhost");
      } catch {
        throw new HttpError(400, "invalid_request", "无效的请求 URL");
      }
      const action = routeAction(url.pathname);
      if (!action)
        throw new HttpError(404, "not_found", "未知的 run service 路由");
      const expectedMethod =
        action === "start" || action === "stop" ? "POST" : "GET";
      if (request.method !== expectedMethod) {
        response.setHeader("allow", expectedMethod);
        throw new HttpError(
          405,
          "method_not_allowed",
          `${url.pathname} 要求使用 ${expectedMethod}`,
        );
      }

      const contentLength = Number(request.headers["content-length"]);
      if (
        Number.isFinite(contentLength) &&
        contentLength > MAX_JSON_BODY_BYTES
      ) {
        request.resume();
        throw new HttpError(
          413,
          "request_body_too_large",
          `JSON 请求体不得超过 ${MAX_JSON_BODY_BYTES} 字节`,
        );
      }

      const rawArguments =
        expectedMethod === "POST"
          ? withRouteAction(await readJsonBody(request), action)
          : queryArguments(url, action);
      let input;
      try {
        input = parseRunServiceArguments(rawArguments);
      } catch (error) {
        if (error instanceof RunServiceValidationError) {
          throw new HttpError(400, error.code, error.message, error.errors);
        }
        throw error;
      }
      if (input.action !== action) {
        throw new HttpError(
          400,
          "invalid_run_service_arguments",
          `${url.pathname} 的 action 必须是 ${action}`,
        );
      }

      const result = await this.callManager(input);
      sendJson(response, 200, result);
    } catch (error) {
      sendError(response, error);
    }
  }

  private callManager(
    input: ReturnType<typeof parseRunServiceArguments>,
  ): Promise<unknown> {
    switch (input.action) {
      case "start":
        return this.manager.start(input);
      case "stop":
        return this.manager.stop(input.service);
      case "status":
        return this.manager.status(input.service);
      case "logs":
        return this.manager.logs(input.service, {
          tail_lines: input.tail_lines,
          tail_bytes: input.tail_bytes,
        });
      case "list":
        return this.manager.list();
    }
  }
}
