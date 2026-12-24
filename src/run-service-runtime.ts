import {
	RunServiceManager,
	type RunServiceManagerListResult,
	type RunServiceManagerLogsResult,
	type RunServiceManagerOptions,
	type RunServiceManagerStartResult,
	type RunServiceStatusResult,
	type RunServiceManagerStopResult,
} from "./run-service-manager.ts";
import { RunServiceServer, type RunServiceServerInfo } from "./run-service-server.ts";
import type { RunServiceToolInput } from "./run-service-tool.ts";

const STOP_ALL_TIMEOUT_MS = 3000;

export type RunServiceRuntimeResult =
	| RunServiceManagerStartResult
	| RunServiceStatusResult
	| RunServiceManagerLogsResult
	| RunServiceManagerStopResult
	| RunServiceManagerListResult;

/** Session-scoped owner of the run-service manager and its loopback HTTP server. */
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
		if (this.shuttingDown) throw new Error("Run service runtime is shutting down");
		const info = await this.server.listen();
		if (this.shuttingDown) throw new Error("Run service runtime shut down while starting");
		return info;
	}

	async execute(args: RunServiceToolInput): Promise<RunServiceRuntimeResult> {
		if (this.shuttingDown) throw new Error("Run service runtime is shutting down");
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
		// Start both operations before awaiting either one so shutdown remains bounded
		// even when one resource is slow or fails.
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
