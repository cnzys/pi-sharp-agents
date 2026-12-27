import { defineTool, type AgentToolResult, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	RUN_SERVICE_ENDPOINT_ENV,
	RUN_SERVICE_TOOL_NAME,
	RUN_SERVICE_TOKEN_ENV,
	SUBAGENT_ENV,
} from "./constants.ts";
import { RunServiceClient, RunServiceClientError } from "./run-service-client.ts";
import {
	formatRunServiceResult,
	parseRunServiceArguments,
	RunServiceParams,
} from "./run-service-tool.ts";

function errorResult(error: { code: string; message: string; status?: number; serverCode?: string; details?: unknown }) {
	const payload = {
		code: error.code,
		message: error.message,
		...(error.status !== undefined ? { status: error.status } : {}),
		...(error.serverCode !== undefined ? { serverCode: error.serverCode } : {}),
		...(error.details !== undefined ? { details: error.details } : {}),
	};
	return {
		content: [{ type: "text" as const, text: JSON.stringify({ error: payload }) }],
		details: { error: payload },
		isError: true,
	};
}

export default function runServiceExtension(pi: ExtensionAPI): void {
	if (process.env[SUBAGENT_ENV] !== "1") return;

	pi.registerTool(defineTool({
		name: RUN_SERVICE_TOOL_NAME,
		label: "Run Service",
		description: "Run and inspect long-running services in the main Agent while developing and testing software in the current project. Requests are forwarded to the main Agent; services are never spawned locally by a subagent.",
		parameters: RunServiceParams,
		async execute(_toolCallId, params, signal): Promise<AgentToolResult<unknown>> {
			const input = parseRunServiceArguments(params);
			const endpoint = process.env[RUN_SERVICE_ENDPOINT_ENV];
			const token = process.env[RUN_SERVICE_TOKEN_ENV];
			if (!endpoint || !token) {
				return errorResult({
					code: "main_unavailable",
					message: "run_service is unavailable because the main Agent did not provide its service endpoint and token",
				});
			}

			try {
				const result = await new RunServiceClient({ endpoint, token }).request(input, { signal });
				return {
					content: [{ type: "text" as const, text: formatRunServiceResult(result) }],
					details: result,
				};
			} catch (error) {
				if (error instanceof RunServiceClientError) {
					return errorResult({
						code: error.code,
						message: error.message,
						...(error.status !== undefined ? { status: error.status } : {}),
						...(error.serverCode !== undefined ? { serverCode: error.serverCode } : {}),
						...(error.details !== undefined ? { details: error.details } : {}),
					});
				}
				throw error;
			}
		},
	}));
}
