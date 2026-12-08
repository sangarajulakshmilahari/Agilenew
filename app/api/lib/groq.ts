import Groq from "groq-sdk";
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool,
  ChatCompletionToolMessageParam,
} from "groq-sdk/resources/chat/completions";
import type { AcarshActor } from "@/app/api/lib/acarshIdentity";
import { McpError, withMcpSessions, type McpDomain, type McpToolCallResult } from "@/app/api/lib/mcp-client";

type EmployeeContext = {
  userId: number;
  username: string;
};

export type AssistantReplyResult = {
  reply: string;
  toolCalls: McpToolCallResult[];
};

const EMPLOYEE_ASSISTANT_SYSTEM_PROMPT = `You are the internal Adroitent Employee Assistant.

Your responsibilities:
- Help employees with Agile Sourcing Portal and ACARSH CRM questions.
- Portal/employee portal questions must use tools from the PORTAL MCP server.
- ACARSH/CRM questions must use tools from the ACARSH MCP server.
- Use MCP tools whenever factual application or database information is required.
- Never invent database records, application data, tool results, or actions.
- If the relevant MCP server or tool is unavailable, say that system is temporarily unavailable.
- Never expose secrets, API keys, access tokens, cookies, passwords, or database credentials.
- Never expose private information about another employee.`;

const MAX_TOOL_CALL_ROUNDS = 5;

export function getGroqConfig() {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  const model = process.env.GROQ_MODEL?.trim();

  if (!apiKey) {
    throw new Error("GROQ_API_KEY_MISSING");
  }

  if (!model) {
    throw new Error("GROQ_MODEL_MISSING");
  }

  return { apiKey, model };
}

export function createGroqClient() {
  const { apiKey } = getGroqConfig();
  return new Groq({ apiKey });
}

function toSafeTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }

  if (Array.isArray(content)) {
    const textParts = content
      .map((item) => {
        if (
          item &&
          typeof item === "object" &&
          "type" in item &&
          (item as { type?: unknown }).type === "text" &&
          "text" in item
        ) {
          return String((item as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .filter(Boolean);

    return textParts.join("\n").trim();
  }

  return "";
}

function stringifyToolResult(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseToolArguments(rawArgs: string | undefined): Record<string, unknown> {
  if (!rawArgs?.trim()) return {};
  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function detectDomain(message: string): McpDomain | "mixed" | "general" {
  const normalized = message.toLowerCase();
  const portalPattern = /\b(portal|employee portal|birthday|birthdays|holiday|holidays|article|articles|event|events|employee corner)\b/;
  const acarshPattern = /\b(acarsh|crm|customer|customers|lead|leads|opportunity|opportunities|account|accounts|contact|contacts)\b/;
  const portal = portalPattern.test(normalized);
  const acarsh = acarshPattern.test(normalized);

  if (portal && acarsh) return "mixed";
  if (portal) return "portal";
  if (acarsh) return "acarsh";
  return "general";
}

function exposedToolName(server: McpDomain, toolName: string): string {
  return `${server}__${toolName}`;
}

function parseExposedToolName(exposedName: string): { server: McpDomain; toolName: string } | null {
  const separator = exposedName.indexOf("__");
  if (separator <= 0) return null;

  const server = exposedName.slice(0, separator);
  const toolName = exposedName.slice(separator + 2);
  if ((server !== "portal" && server !== "acarsh") || !toolName) return null;

  return { server, toolName };
}

function toolErrorResult(name: string, args: Record<string, unknown>, server: McpDomain, message: string): McpToolCallResult {
  return {
    name,
    args,
    server,
    result: { error: message },
  };
}

async function runAssistantConversationWithTools(params: {
  employee: EmployeeContext;
  acarshActor: AcarshActor;
  userMessage: string;
}): Promise<AssistantReplyResult> {
  if (!Number.isInteger(params.employee.userId) || params.employee.userId <= 0) {
    throw new Error("UNAUTHORIZED_EMPLOYEE");
  }

  const { model } = getGroqConfig();
  const groq = createGroqClient();
  const detectedDomain = detectDomain(params.userMessage);
  console.info("[assistant] detected domain:", detectedDomain);

  return withMcpSessions(params.acarshActor, async ({ availability, listTools, callTool }) => {
    for (const server of availability) {
      if (!server.available) {
        console.warn("[assistant] MCP server unavailable:", {
          domain: server.domain,
          reason: server.reason ?? "unavailable",
        });
      }
    }

    const mcpTools = await listTools();
    console.info("[assistant] discovered MCP tools:", {
      count: mcpTools.length,
      servers: [...new Set(mcpTools.map((tool) => tool.server))],
    });

    const messages: ChatCompletionMessageParam[] = [
      {
        role: "system",
        content: EMPLOYEE_ASSISTANT_SYSTEM_PROMPT,
      },
      {
        role: "system",
        content:
          "Tool names are prefixed with their MCP server: portal__ for Agile Sourcing Portal and acarsh__ for ACARSH CRM. Choose the prefix that matches the requested application.",
      },
      {
        role: "system",
        content: `MCP availability: ${availability
          .map((server) => `${server.domain}=${server.available ? "available" : server.reason ?? "unavailable"}`)
          .join(", ")}`,
      },
      {
        role: "user",
        content: params.userMessage,
      },
    ];

    const tools: ChatCompletionTool[] = mcpTools.map((tool) => ({
      type: "function",
      function: {
        name: exposedToolName(tool.server, tool.name),
        description: `[${tool.server.toUpperCase()} MCP] ${tool.description}`,
        parameters: tool.inputSchema,
      },
    }));

    const executedToolCalls: McpToolCallResult[] = [];

    for (let round = 0; round < MAX_TOOL_CALL_ROUNDS; round += 1) {
      let completion;
      try {
        completion = await groq.chat.completions.create({
          model,
          temperature: 1,
          max_completion_tokens: 2048,
          reasoning_effort: "medium",
          stream: false,
          messages,
          tools,
          tool_choice: "auto",
          parallel_tool_calls: false,
        });
      } catch (error) {
        console.error("[assistant] Groq request failed:", {
          name: error instanceof Error ? error.name : "UnknownError",
        });
        throw new Error("GROQ_REQUEST_FAILED");
      }

      const choice = completion.choices?.[0];
      const message = choice?.message;

      if (!message) {
        throw new Error("GROQ_EMPTY_RESPONSE");
      }

      messages.push({
        role: message.role ?? "assistant",
        content: message.content ?? "",
        tool_calls: message.tool_calls ?? [],
      } as ChatCompletionAssistantMessageParam);

      const toolCalls: ChatCompletionMessageToolCall[] = Array.isArray(message.tool_calls)
        ? message.tool_calls
        : [];
      if (toolCalls.length === 0) {
        const assistantText = toSafeTextContent(message.content);
        if (!assistantText) {
          throw new Error("GROQ_EMPTY_RESPONSE");
        }

        console.info("[assistant] response completed:", { success: true, toolCallCount: executedToolCalls.length });
        return {
          reply: assistantText,
          toolCalls: executedToolCalls,
        };
      }

      for (const requestedToolCall of toolCalls) {
        const exposedName = requestedToolCall?.function?.name;
        const parsedTool = exposedName ? parseExposedToolName(exposedName) : null;
        if (!exposedName || !parsedTool) {
          console.warn("[assistant] invalid MCP tool response:", { tool: exposedName ?? "missing" });
          continue;
        }

        const parsedArgs = parseToolArguments(requestedToolCall.function.arguments);
        console.info("[assistant] MCP tool selected:", {
          domain: parsedTool.server,
          tool: parsedTool.toolName,
        });

        if (parsedTool.server === "acarsh") {
          console.info(
            `ACARSH MCP → userId=${params.acarshActor.userId}, roleId=${params.acarshActor.roleId}, tool=${parsedTool.toolName}, success=pending`,
          );
        }

        let toolResult: McpToolCallResult;
        try {
          toolResult = await callTool(parsedTool.toolName, parsedArgs, parsedTool.server);
          if (parsedTool.server === "acarsh") {
            console.info(
              `ACARSH MCP → userId=${params.acarshActor.userId}, roleId=${params.acarshActor.roleId}, tool=${parsedTool.toolName}, success=true`,
            );
          } else {
            console.info("[assistant] MCP tool succeeded:", {
              domain: parsedTool.server,
              tool: parsedTool.toolName,
            });
          }
        } catch (error) {
          const code = error instanceof McpError ? error.code : "MCP_UNAVAILABLE";
          const message =
            code === "MCP_TIMEOUT"
              ? "The selected application data source timed out"
              : "The selected application data source is temporarily unavailable";
          if (parsedTool.server === "acarsh") {
            console.warn(
              `ACARSH MCP → userId=${params.acarshActor.userId}, roleId=${params.acarshActor.roleId}, tool=${parsedTool.toolName}, success=false`,
            );
          } else {
            console.warn("[assistant] MCP tool failed:", {
              domain: parsedTool.server,
              tool: parsedTool.toolName,
              code,
            });
          }
          toolResult = toolErrorResult(parsedTool.toolName, parsedArgs, parsedTool.server, message);
        }

        executedToolCalls.push(toolResult);

        messages.push({
          role: "tool",
          tool_call_id: requestedToolCall.id,
          content: stringifyToolResult(toolResult.result),
        } as ChatCompletionToolMessageParam);
      }
    }

    throw new Error("GROQ_TOOL_LOOP_EXCEEDED");
  });
}

export async function getAssistantReply(params: {
  employee: EmployeeContext;
  acarshActor: AcarshActor;
  userMessage: string;
}): Promise<AssistantReplyResult> {
  return runAssistantConversationWithTools(params);
}
