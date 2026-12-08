import { Client } from "@modelcontextprotocol/sdk/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AcarshActor } from "@/app/api/lib/acarshIdentity";

export type McpDomain = "portal" | "acarsh";

export type McpServerConfig = {
  domain: McpDomain;
  envVar: "PORTAL_MCP_URL" | "ACARSH_MCP_URL";
  url: string;
};

export type McpToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  server: McpDomain;
};

export type McpToolCallResult = {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
  server: McpDomain;
};

export type McpAvailability = {
  domain: McpDomain;
  available: boolean;
  reason?: "unavailable" | "timeout";
};

type McpToolContentItem = {
  type?: string;
  text?: string;
};

type McpCallToolResult = {
  structuredContent?: unknown;
  toolResult?: unknown;
  content?: McpToolContentItem[];
  isError?: boolean;
};

type McpSessionClient = {
  config: McpServerConfig;
  listTools: () => Promise<McpToolDefinition[]>;
  callTool: (name: string, args: Record<string, unknown>) => Promise<McpToolCallResult>;
};

export class McpError extends Error {
  constructor(
    public readonly code:
      | "MCP_URL_MISSING"
      | "MCP_URL_INVALID"
      | "MCP_AUTH_MISSING"
      | "MCP_UNAVAILABLE"
      | "MCP_TIMEOUT"
      | "MCP_TOOL_INVALID_RESPONSE",
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "McpError";
  }
}

const MCP_REQUEST_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => Error): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => reject(onTimeout()), timeoutMs);

    promise
      .then((value) => {
        clearTimeout(timeoutId);
        resolve(value);
      })
      .catch((error) => {
        clearTimeout(timeoutId);
        reject(error);
      });
  });
}

function parseMcpUrl(rawUrl: string | undefined, envVar: "PORTAL_MCP_URL" | "ACARSH_MCP_URL"): string {
  const value = rawUrl?.trim();
  if (!value) {
    throw new McpError("MCP_URL_MISSING", `${envVar} is missing`, { envVar });
  }

  try {
    const parsed = new URL(value);
    if (!parsed.protocol.startsWith("http")) {
      throw new Error("Invalid protocol");
    }
    return parsed.toString();
  } catch {
    throw new McpError("MCP_URL_INVALID", `${envVar} is invalid`, { envVar });
  }
}

export function getMcpServerConfigs(): McpServerConfig[] {
  return [
    {
      domain: "portal",
      envVar: "PORTAL_MCP_URL",
      url: parseMcpUrl(process.env.PORTAL_MCP_URL, "PORTAL_MCP_URL"),
    },
    {
      domain: "acarsh",
      envVar: "ACARSH_MCP_URL",
      url: parseMcpUrl(process.env.ACARSH_MCP_URL, "ACARSH_MCP_URL"),
    },
  ];
}

function parseTextContentItems(content: McpToolContentItem[] | undefined) {
  if (!Array.isArray(content)) return null;

  const text = content
    .filter((item) => item && item.type === "text" && typeof item.text === "string")
    .map((item) => item.text?.trim() ?? "")
    .filter(Boolean)
    .join("\n");

  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function normalizeToolResult(raw: McpCallToolResult): unknown {
  if (raw.structuredContent !== undefined) return raw.structuredContent;
  if (raw.toolResult !== undefined) return raw.toolResult;

  const parsed = parseTextContentItems(raw.content);
  if (parsed !== null) return parsed;

  return { isError: Boolean(raw.isError), content: raw.content ?? [] };
}

function acarshRequestHeaders(actor: AcarshActor): Record<string, string> {
  const token = process.env.ACARSH_MCP_INTERNAL_TOKEN?.trim();
  if (!token) {
    throw new McpError("MCP_AUTH_MISSING", "ACARSH MCP internal token is missing", {
      envVar: "ACARSH_MCP_INTERNAL_TOKEN",
      domain: "acarsh",
    });
  }

  return {
    "x-acarsh-internal-token": token,
    "x-acarsh-user-id": String(actor.userId),
    "x-acarsh-role-id": String(actor.roleId),
    "x-acarsh-user-name": actor.username,
  };
}

async function createConnectedClient(config: McpServerConfig, actor?: AcarshActor) {
  const client = new Client(
    {
      name: `agilenext-assistant-${config.domain}`,
      version: "1.0.0",
    },
    {
      capabilities: {},
    },
  );

  const transport = new StreamableHTTPClientTransport(new URL(config.url), {
    ...(config.domain === "acarsh" && actor
      ? { requestInit: { headers: acarshRequestHeaders(actor) } }
      : {}),
  });

  try {
    await withTimeout(
      client.connect(transport),
      MCP_REQUEST_TIMEOUT_MS,
      () => new McpError("MCP_TIMEOUT", `MCP connection timeout for ${config.domain}`, { domain: config.domain }),
    );
  } catch (error) {
    await transport.close().catch(() => undefined);
    if (error instanceof McpError) throw error;
    throw new McpError("MCP_UNAVAILABLE", `Unable to connect to MCP server: ${config.domain}`, {
      domain: config.domain,
    });
  }

  return { client, transport };
}

export async function withMcpSessions<T>(
  actor: AcarshActor,
  callback: (session: {
    servers: McpServerConfig[];
    availability: McpAvailability[];
    listTools: () => Promise<McpToolDefinition[]>;
    callTool: (name: string, args: Record<string, unknown>, server?: McpDomain) => Promise<McpToolCallResult>;
  }) => Promise<T>,
): Promise<T> {
  const servers = getMcpServerConfigs();
  const connectionResults = await Promise.all(
    servers.map(async (server) => {
      try {
        return { server, connection: await createConnectedClient(server, actor), error: null };
      } catch (error) {
        return { server, connection: null, error };
      }
    }),
  );

  const connections = connectionResults.flatMap((result) => (result.connection ? [result.connection] : []));
  const availability: McpAvailability[] = connectionResults.map((result) => {
    if (!result.error) return { domain: result.server.domain, available: true };
    const reason = result.error instanceof McpError && result.error.code === "MCP_TIMEOUT" ? "timeout" : "unavailable";
    return { domain: result.server.domain, available: false, reason };
  });

  if (connections.length === 0) {
    const timedOut = connectionResults.some(
      (result) => result.error instanceof McpError && result.error.code === "MCP_TIMEOUT",
    );
    throw new McpError(timedOut ? "MCP_TIMEOUT" : "MCP_UNAVAILABLE", "No MCP servers are available");
  }

  try {
    const sessionClients: McpSessionClient[] = connectionResults.flatMap((result) => {
      if (!result.connection) return [];
      const { client } = result.connection;
      const config = result.server;

      return [
        {
          config,
          listTools: async () => {
            const listed = await withTimeout(
              client.listTools(),
              MCP_REQUEST_TIMEOUT_MS,
              () =>
                new McpError("MCP_TIMEOUT", `MCP listTools timeout for ${config.domain}`, {
                  domain: config.domain,
                }),
            );

            return (listed.tools ?? []).map((tool) => ({
              name: tool.name,
              description: tool.description ?? "",
              inputSchema: (tool.inputSchema as Record<string, unknown>) ?? {
                type: "object",
                properties: {},
              },
              server: config.domain,
            }));
          },
          callTool: async (name: string, args: Record<string, unknown>) => {
            let rawResult: McpCallToolResult;
            try {
              rawResult = (await withTimeout(
                client.callTool({
                  name,
                  arguments: args,
                }),
                MCP_REQUEST_TIMEOUT_MS,
                () =>
                  new McpError("MCP_TIMEOUT", `MCP callTool timeout for ${config.domain}:${name}`, {
                    domain: config.domain,
                    tool: name,
                  }),
              )) as McpCallToolResult;
            } catch (error) {
              if (error instanceof McpError) throw error;
              throw new McpError("MCP_TOOL_INVALID_RESPONSE", `Invalid MCP tool response for ${name}`, {
                domain: config.domain,
                tool: name,
              });
            }

            return {
              name,
              args,
              server: config.domain,
              result: normalizeToolResult(rawResult),
            };
          },
        },
      ];
    });

    const toolRegistry = new Map<string, McpSessionClient>();

    const listTools = async () => {
      const listed = await Promise.all(sessionClients.map((sessionClient) => sessionClient.listTools()));
      const merged = listed.flat();

      for (const tool of merged) {
        const owner = sessionClients.find((sessionClient) => sessionClient.config.domain === tool.server);
        if (owner) toolRegistry.set(`${tool.server}:${tool.name}`, owner);
      }

      return merged;
    };

    const callTool = async (name: string, args: Record<string, unknown>, server?: McpDomain) => {
      const matches = [...toolRegistry.entries()].filter(([key]) => key.endsWith(`:${name}`));
      const resolved = server
        ? toolRegistry.get(`${server}:${name}`)
        : matches.length === 1
          ? matches[0][1]
          : undefined;

      if (!resolved) {
        throw new McpError("MCP_TOOL_INVALID_RESPONSE", `Unknown MCP tool: ${name}`, {
          tool: name,
          ...(server ? { domain: server } : {}),
        });
      }

      return resolved.callTool(name, args);
    };

    return await callback({
      servers,
      availability,
      listTools,
      callTool,
    });
  } finally {
    await Promise.all(connections.map((connection) => connection.transport.close().catch(() => undefined)));
  }
}
