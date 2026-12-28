import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { SUBAGENT_ENV } from "../../src/constants.ts";

const registeredFixtureTools: string[] = [];

export const faux = fauxProvider({
  provider: "sharp-test",
  models: [
    {
      id: "model-a",
      name: "Sharp Test A",
      reasoning: true,
      input: ["text"],
      contextWindow: 128000,
      maxTokens: 4096,
    },
  ],
});

const respond: FauxResponseFactory = async (context, options, state) => {
  const users = context.messages.filter((message) => message.role === "user");
  const last = users.at(-1);
  const text = last
    ? typeof last.content === "string"
      ? last.content
      : last.content
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("")
    : "";
  if (text.includes("SLOW_RESPONSE")) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  const system = getCurrentSystemPrompt(context.messages);
  const toolResults = context.messages.filter(
    (message) => message.role === "toolResult",
  );
  if (text.includes("DELEGATE_VIA_TOOL") && toolResults.length === 0) {
    return {
      ...fauxAssistantMessage(
        fauxToolCall("Agent", {
          subagent_arr: [
            {
              mode: "create",
              label: "Run E2E child task",
              agent_type: "marker",
              prompt: "Complete the E2E child task and REPORT_CHILD_TOOLS.",
              model: "sharp-test/model-a",
              thinking: "low",
            },
          ],
        }),
        { stopReason: "toolUse" },
      ),
      ...(options?.reasoning ? { thinkingLevel: options.reasoning } : {}),
    };
  }
  if (text.includes("DELEGATE_VIA_TOOL") && toolResults.length > 0) {
    return {
      ...fauxAssistantMessage(
        `E2E_DONE tools=${getCurrentTools(context.messages)
          .map((tool) => tool.name)
          .join(",")}`,
      ),
      ...(options?.reasoning ? { thinkingLevel: options.reasoning } : {}),
    };
  }
  if (text.includes("INVOKE_TEST_MCP") && toolResults.length === 0) {
    return {
      ...fauxAssistantMessage(
        fauxToolCall("mcp__sharptest__echo", { text: "hello-mcp" }),
        { stopReason: "toolUse" },
      ),
      ...(options?.reasoning ? { thinkingLevel: options.reasoning } : {}),
    };
  }
  if (text.includes("INVOKE_TEST_MCP") && toolResults.length > 0) {
    const resultText =
      toolResults
        .at(-1)
        ?.content.filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n") ?? "";
    return {
      ...fauxAssistantMessage(
        `CHILD_TOOLS=${getCurrentTools(context.messages)
          .map((tool) => tool.name)
          .join(",")}; MCP_CALL_RESULT=${resultText}`,
      ),
      ...(options?.reasoning ? { thinkingLevel: options.reasoning } : {}),
    };
  }
  if (
    text.includes("REPORT_CHILD_TOOLS") &&
    !text.includes("INVOKE_TEST_MCP")
  ) {
    return {
      ...fauxAssistantMessage(
        `CHILD_TOOLS=${getCurrentTools(context.messages)
          .map((tool) => tool.name)
          .join(
            ",",
          )}; marker=${system.includes("UNIQUE_AGENT_ADDENDUM") ? "UNIQUE_AGENT_ADDENDUM" : "none"}; restriction=${system.includes("禁止继续委派")}; fixture_registered=${registeredFixtureTools.join(",")}`,
      ),
      ...(options?.reasoning ? { thinkingLevel: options.reasoning } : {}),
    };
  }
  const markers = [
    "SUBAGENT_CALIBRATION_V1",
    "SUBAGENT_CALIBRATION_V2",
    "MAIN_CALIBRATION",
    "UNIQUE_AGENT_ADDENDUM",
    "CHANGED_AGENT_DEFINITION",
    "SUBAGENT_COMMON_V1",
    "SUBAGENT_COMMON_V2",
  ].filter((marker) => system.includes(marker));
  return {
    ...fauxAssistantMessage(
      `call=${state.callCount}; users=${users.length}; last=${text}; markers=${markers.join(",") || "none"}`,
    ),
    ...(options?.reasoning ? { thinkingLevel: options.reasoning } : {}),
  };
};

// 宿主运行可能需要一份响应给 Agent 工具调用、另一份给最终回答。
// 每个隔离的子进程通常只消耗第一份响应。
faux.setResponses([respond, respond]);

export default function sharpTestProvider(pi: ExtensionAPI): void {
  pi.registerProvider(faux.provider);
  pi.registerTool(
    defineTool({
      name: "subagent",
      label: "subagent",
      description:
        "Test-only nested delegation tool that must be excluded from child processes",
      parameters: Type.Object({}),
      execute: async () => ({
        content: [
          { type: "text", text: "nested delegation should be unavailable" },
        ],
        details: {},
      }),
    }),
  );

  if (process.env[SUBAGENT_ENV] === "1") {
    registeredFixtureTools.unshift("subagent");
    for (const name of [
      "Agent",
      "SubagentWorkflow",
      "steer_subagent",
      "send_subagent_message",
    ]) {
      pi.registerTool(
        defineTool({
          name,
          label: name,
          description:
            "Test-only delegation probe that child --exclude-tools must remove",
          parameters: Type.Object({}),
          execute: async () => ({
            content: [
              { type: "text", text: "delegation probe should be excluded" },
            ],
            details: {},
          }),
        }),
      );
      registeredFixtureTools.push(name);
    }
    pi.registerTool(
      defineTool({
        name: "mcp__fixture__probe",
        label: "mcp__fixture__probe",
        description:
          "Test-only MCP-prefixed probe that must survive child --exclude-tools",
        parameters: Type.Object({}),
        execute: async () => ({
          content: [{ type: "text", text: "mcp fixture probe" }],
          details: {},
        }),
      }),
    );
  }
}
