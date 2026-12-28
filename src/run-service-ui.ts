import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type KeybindingsManager,
  type TUI,
} from "@earendil-works/pi-tui";
import type { RunServiceTaskSummary } from "./run-service-manager.ts";
import type { RunServiceRuntimeResult } from "./run-service-runtime.ts";
import {
  RUN_SERVICE_DEFAULT_TAIL_BYTES,
  RUN_SERVICE_DEFAULT_TAIL_LINES,
  type RunServiceToolInput,
} from "./run-service-tool.ts";

export const RUN_SERVICE_UI_REFRESH_MS = 1000;
const LOG_VIEWPORT_LINES = 12;

export interface ServicesOverlayRuntime {
  execute(args: RunServiceToolInput): Promise<RunServiceRuntimeResult>;
}

export interface ServicesOverlayOptions {
  tui: TUI;
  theme: Theme;
  keybindings: KeybindingsManager;
  runtime: ServicesOverlayRuntime;
  onClose: () => void;
  now?: () => number;
}

type ServiceView = "list" | "logs";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatUptime(service: RunServiceTaskSummary, now: number): string {
  const startedAt = Date.parse(service.startedAt);
  if (!Number.isFinite(startedAt)) return "-";
  const endedAt =
    service.finishedAt === undefined ? now : Date.parse(service.finishedAt);
  const seconds = Math.max(
    0,
    Math.floor(((Number.isFinite(endedAt) ? endedAt : now) - startedAt) / 1000),
  );
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m`;
}

function statusColor(
  status: RunServiceTaskSummary["status"],
): "success" | "warning" | "error" | "dim" {
  if (status === "running") return "success";
  if (status === "starting" || status === "stopping") return "warning";
  if (status === "failed") return "error";
  return "dim";
}

/** 交互式 run-service 列表与日志查看器。所有运行时 IO 都在 render() 之外进行。 */
export class ServicesOverlayComponent implements Component {
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly runtime: ServicesOverlayRuntime;
  private readonly onClose: () => void;
  private readonly now: () => number;
  private readonly timer: ReturnType<typeof setInterval>;

  private services: RunServiceTaskSummary[] = [];
  private selectedService: string | undefined;
  private view: ServiceView = "list";
  private error: string | undefined;
  private notice: string | undefined;
  private refreshing = false;
  private stopping = false;
  private disposed = false;
  private refreshGeneration = 0;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  private logsOutput = "";
  private logsTruncated = false;
  private logsError: string | undefined;
  private logsService: string | undefined;
  private logScroll = 0;
  private logFollow = true;
  private renderedLogLines: string[] = [];

  constructor(options: ServicesOverlayOptions) {
    this.tui = options.tui;
    this.theme = options.theme;
    this.keybindings = options.keybindings;
    this.runtime = options.runtime;
    this.onClose = options.onClose;
    this.now = options.now ?? Date.now;
    this.timer = setInterval(
      () => void this.refresh(),
      RUN_SERVICE_UI_REFRESH_MS,
    );
    this.timer.unref?.();
    void this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.disposed) return;
    const generation = ++this.refreshGeneration;
    const selected = this.selectedService;
    const wantsLogs = this.view === "logs" && selected !== undefined;
    this.refreshing = true;
    this.changed();
    try {
      const [listResult, logsResult] = await Promise.all([
        this.runtime.execute({ action: "list" }),
        wantsLogs
          ? this.runtime.execute({
              action: "logs",
              service: selected,
              tail_lines: RUN_SERVICE_DEFAULT_TAIL_LINES,
              tail_bytes: RUN_SERVICE_DEFAULT_TAIL_BYTES,
            })
          : Promise.resolve(undefined),
      ]);
      if (this.disposed || generation !== this.refreshGeneration) return;

      if (listResult.action === "list" && "services" in listResult) {
        this.services = listResult.services;
        this.error = undefined;
        if (
          !this.services.some(
            (service) => service.service === this.selectedService,
          )
        ) {
          this.selectedService = this.services[0]?.service;
          if (this.selectedService === undefined) this.view = "list";
        }
      } else {
        this.error =
          "code" in listResult
            ? listResult.message
            : "Failed to list run services";
      }

      if (wantsLogs && selected !== undefined) {
        if (logsResult?.action === "logs" && "output" in logsResult) {
          if (this.selectedService === selected) {
            this.logsOutput = logsResult.output;
            this.logsTruncated = logsResult.truncated;
            this.logsError = undefined;
            if (this.logFollow) this.logScroll = Number.MAX_SAFE_INTEGER;
          }
        } else if (logsResult && "code" in logsResult) {
          this.logsError = logsResult.message;
        } else if (logsResult) {
          this.logsError = "Failed to read run service logs";
        }
      }
      this.changed();
    } catch (error) {
      if (this.disposed || generation !== this.refreshGeneration) return;
      this.error = errorMessage(error);
      this.changed();
    } finally {
      if (!this.disposed && generation === this.refreshGeneration)
        this.refreshing = false;
    }
  }

  handleInput(data: string): void {
    if (this.disposed) return;
    if (data === "q") {
      this.close();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      if (this.view === "logs") {
        this.view = "list";
        this.logsOutput = "";
        this.logsError = undefined;
        this.logScroll = 0;
        this.changed();
        void this.refresh();
      } else {
        this.close();
      }
      return;
    }
    if (data === "r") {
      void this.refresh();
      return;
    }

    if (this.view === "logs") {
      if (this.keybindings.matches(data, "tui.select.up")) this.scrollLogs(-1);
      else if (this.keybindings.matches(data, "tui.select.down"))
        this.scrollLogs(1);
      else if (this.keybindings.matches(data, "tui.select.pageUp"))
        this.scrollLogs(-LOG_VIEWPORT_LINES);
      else if (this.keybindings.matches(data, "tui.select.pageDown"))
        this.scrollLogs(LOG_VIEWPORT_LINES);
      return;
    }

    if (this.keybindings.matches(data, "tui.select.up")) {
      this.moveSelection(-1);
    } else if (this.keybindings.matches(data, "tui.select.down")) {
      this.moveSelection(1);
    } else if (data === "l") {
      this.openLogs();
    } else if (data === "s") {
      void this.stopSelected();
    }
  }

  render(width: number): readonly string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    this.cachedWidth = width;
    this.cachedLines =
      this.view === "logs" ? this.renderLogs(width) : this.renderList(width);
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.refreshGeneration++;
    clearInterval(this.timer);
    this.invalidate();
  }

  close(): void {
    if (this.disposed) return;
    this.dispose();
    this.onClose();
  }

  private changed(): void {
    this.invalidate();
    this.tui.requestRender();
  }

  private moveSelection(delta: number): void {
    if (this.services.length === 0) return;
    const current = this.services.findIndex(
      (service) => service.service === this.selectedService,
    );
    const next =
      (current + delta + this.services.length) % this.services.length;
    this.selectedService = this.services[next]?.service;
    this.notice = undefined;
    this.changed();
  }

  private openLogs(): void {
    if (this.selectedService === undefined) return;
    this.view = "logs";
    this.logsService = this.selectedService;
    this.logsOutput = "";
    this.logsError = undefined;
    this.logsTruncated = false;
    this.logScroll = 0;
    this.logFollow = true;
    this.changed();
    void this.refresh();
  }

  private async stopSelected(): Promise<void> {
    const service = this.selectedService;
    if (service === undefined || this.stopping) return;
    this.stopping = true;
    this.notice = undefined;
    this.changed();
    try {
      const result = await this.runtime.execute({ action: "stop", service });
      if (this.disposed) return;
      if ("code" in result) this.error = result.message;
      else {
        this.error = undefined;
        this.notice =
          "message" in result
            ? (result.message ?? `Stop requested for ${service}`)
            : `Stop requested for ${service}`;
      }
    } catch (error) {
      if (!this.disposed) this.error = errorMessage(error);
    } finally {
      if (!this.disposed) {
        this.stopping = false;
        await this.refresh();
      }
    }
  }

  private scrollLogs(delta: number): void {
    const maximum = this.maxLogScroll();
    const current = Math.min(this.logScroll, maximum);
    this.logScroll = Math.min(maximum, Math.max(0, current + delta));
    this.logFollow = this.logScroll >= maximum;
    this.changed();
  }

  private maxLogScroll(): number {
    return Math.max(0, this.renderedLogLines.length - LOG_VIEWPORT_LINES);
  }

  private renderList(width: number): string[] {
    const innerWidth = Math.max(1, width - 2);
    const columns: Array<{
      label: string;
      width: number;
      value: (service: RunServiceTaskSummary) => string;
    }> = [
      {
        label: "service",
        width: Math.max(12, Math.floor(innerWidth * 0.3)),
        value: (service) => service.service,
      },
      { label: "status", width: 10, value: (service) => service.status },
    ];
    if (innerWidth >= 40)
      columns.push({
        label: "pid",
        width: 8,
        value: (service) =>
          service.pid === undefined ? "-" : String(service.pid),
      });
    if (innerWidth >= 58)
      columns.push({
        label: "port",
        width: 6,
        value: (service) =>
          service.port === undefined ? "-" : String(service.port),
      });
    if (innerWidth >= 82)
      columns.push({
        label: "uptime",
        width: 9,
        value: (service) => formatUptime(service, this.now()),
      });
    if (innerWidth >= 108)
      columns.push({
        label: "taskId",
        width: Math.max(12, innerWidth - 79),
        value: (service) => service.taskId,
      });

    const content: string[] = [];
    if (this.services.length === 0) {
      content.push(
        this.error
          ? this.theme.fg("error", this.error)
          : this.theme.fg("dim", "No run services in this session."),
      );
    } else {
      content.push(this.renderTableHeader(columns));
      for (const service of this.services) {
        const selected = service.service === this.selectedService;
        const cells = columns.map((column, index) => {
          const value = column.value(service);
          const text = truncateToWidth(value, column.width, "…", true);
          if (index === 0)
            return `${selected ? this.theme.fg("accent", ">") : " "} ${selected ? this.theme.style(text, { fg: "accent", bold: true }) : text}`;
          if (index === 1)
            return this.theme.fg(statusColor(service.status), text);
          return this.theme.fg("dim", text);
        });
        content.push(cells.join(" "));
      }
    }

    const selected = this.services.find(
      (service) => service.service === this.selectedService,
    );
    if (selected) {
      content.push("");
      if (innerWidth >= 48)
        content.push(
          this.theme.fg(
            "muted",
            `uptime: ${formatUptime(selected, this.now())}`,
          ),
        );
      if (innerWidth >= 72)
        content.push(this.theme.fg("muted", `taskId: ${selected.taskId}`));
      if (innerWidth >= 100) {
        content.push(this.theme.fg("muted", `stdout: ${selected.stdoutPath}`));
        content.push(this.theme.fg("muted", `stderr: ${selected.stderrPath}`));
      }
    }
    if (this.error && this.services.length > 0)
      content.push(this.theme.fg("error", this.error));
    if (this.notice) content.push(this.theme.fg("success", this.notice));
    if (this.refreshing) content.push(this.theme.fg("dim", "Refreshing…"));
    content.push(
      this.theme.fg(
        "dim",
        "↑↓ select · r refresh · l logs · s stop · q/Esc close",
      ),
    );
    return this.box(content, width, `Run services (${this.services.length})`);
  }

  private renderTableHeader(
    columns: Array<{ label: string; width: number }>,
  ): string {
    return columns
      .map((column) => truncateToWidth(column.label, column.width, "", true))
      .join(" ");
  }

  private renderLogs(width: number): string[] {
    const innerWidth = Math.max(1, width - 2);
    const logWidth = Math.max(1, innerWidth - 2);
    this.renderedLogLines =
      this.logsOutput.length > 0
        ? wrapTextWithAnsi(this.logsOutput, logWidth)
        : [];
    const maximum = this.maxLogScroll();
    const offset = Math.min(this.logScroll, maximum);
    const visible = this.renderedLogLines.slice(
      offset,
      offset + LOG_VIEWPORT_LINES,
    );
    const content: string[] = [
      this.theme.fg(
        "accent",
        `Logs · ${this.logsService ?? this.selectedService ?? "-"}`,
      ),
      this.theme.fg(
        "dim",
        `${offset + 1}-${Math.min(offset + LOG_VIEWPORT_LINES, this.renderedLogLines.length)} of ${this.renderedLogLines.length}${this.logsTruncated ? " · tail truncated" : ""}`,
      ),
    ];
    if (this.logsError) content.push(this.theme.fg("error", this.logsError));
    else if (this.renderedLogLines.length === 0)
      content.push(
        this.theme.fg("dim", this.refreshing ? "Loading logs…" : "(no output)"),
      );
    else content.push(...visible.map((line) => ` ${line}`));
    while (content.length < 2 + LOG_VIEWPORT_LINES) content.push("");
    if (this.refreshing) content.push(this.theme.fg("dim", "Refreshing…"));
    content.push(
      this.theme.fg(
        "dim",
        "↑↓/PgUp/PgDn scroll · r refresh · Esc back · q close",
      ),
    );
    return this.box(content, width, "Run service logs");
  }

  private box(content: string[], width: number, title: string): string[] {
    if (width <= 2) return [truncateToWidth(title, width)];
    const innerWidth = width - 2;
    const titleText = truncateToWidth(
      ` ${title} `,
      Math.max(0, innerWidth - 2),
    );
    const remaining = Math.max(0, innerWidth - visibleWidth(titleText));
    const left = Math.floor(remaining / 2);
    const border = (text: string) => this.theme.fg("border", text);
    const lines = [
      border(`╭${"─".repeat(left)}`) +
        this.theme.fg("accent", titleText) +
        border(`${"─".repeat(remaining - left)}╮`),
    ];
    for (const line of content) {
      for (const wrapped of wrapTextWithAnsi(line, innerWidth)) {
        lines.push(
          border("│") +
            truncateToWidth(wrapped, innerWidth, "", true) +
            border("│"),
        );
      }
    }
    lines.push(border(`╰${"─".repeat(innerWidth)}╯`));
    return lines;
  }
}
