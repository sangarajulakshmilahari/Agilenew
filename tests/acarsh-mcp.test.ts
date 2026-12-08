import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { AcarshIdentityError, resolveAcarshActor } from "../app/api/lib/acarshIdentity";
import { withMcpSessions } from "../app/api/lib/mcp-client";

const actor = { userId: 77, roleId: 2 as const, username: "Sales User" };

test("resolves an ACARSH actor from KeycloakId", async () => {
  process.env.DB_HOST = "localhost";
  process.env.DB_PORT = "3306";
  process.env.DB_USER = "test-user";
  process.env.DB_PASSWORD = "test-password";
  process.env.ACARSH_DB_NAME = "acarsh_db";
  const db = await import("../config/acarshDb");
  const execute = mock.method(db.getAcarshPool(), "execute", async () => [
    [{ UserId: 77, RoleId: 2, UserName: "Sales User" }],
  ]);

  const resolved = await resolveAcarshActor("keycloak-1");

  assert.deepEqual(resolved, actor);
  assert.equal(execute.mock.calls[0].arguments[1][0], "keycloak-1");
  execute.mock.restore();
});

test("reports a missing ACARSH user", async () => {
  const db = await import("../config/acarshDb");
  const execute = mock.method(db.getAcarshPool(), "execute", async () => [[]]);

  await assert.rejects(() => resolveAcarshActor("missing"), AcarshIdentityError);
  execute.mock.restore();
});

test("rejects an unsupported ACARSH role", async () => {
  const db = await import("../config/acarshDb");
  const execute = mock.method(db.getAcarshPool(), "execute", async () => [
    [{ UserId: 77, RoleId: 3, UserName: "Admin User" }],
  ]);

  await assert.rejects(
    () => resolveAcarshActor("keycloak-1"),
    (error: unknown) => error instanceof AcarshIdentityError && error.code === "ACARSH_ROLE_UNSUPPORTED",
  );
  execute.mock.restore();
});

test("sends actor headers on ACARSH MCP requests and calls the selected tool", async () => {
  process.env.PORTAL_MCP_URL = "http://127.0.0.1:8040/mcp";
  process.env.ACARSH_MCP_URL = "http://127.0.0.1:8030/mcp";
  process.env.ACARSH_MCP_INTERNAL_TOKEN = "server-token";

  const requests: Array<{ url: string; headers: Headers }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const url = String(input);
    requests.push({ url, headers });
    const body = JSON.parse(String(init?.body));

    if (body.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } },
      });
    }

    if (body.method === "tools/list") {
      const name = url.includes(":8030") ? "count_my_leads" : "get_todays_birthdays";
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name, inputSchema: { type: "object" } }] } });
    }

    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: { structuredContent: { count: 4 } },
    });
  }) as typeof fetch;

  try {
    const result = await withMcpSessions(actor, async (session) => {
      const tools = await session.listTools();
      assert.equal(tools.some((tool) => tool.server === "acarsh" && tool.name === "count_my_leads"), true);
      return session.callTool("count_my_leads", {}, "acarsh");
    });

    assert.equal((result.result as { count: number }).count, 4);
    const acarshRequests = requests.filter((request) => request.url.includes(":8030"));
    const portalRequests = requests.filter((request) => request.url.includes(":8040"));
    assert.ok(acarshRequests.length >= 3);
    assert.ok(portalRequests.length >= 2);
    for (const request of acarshRequests) {
      assert.equal(request.headers.get("x-acarsh-internal-token"), "server-token");
      assert.equal(request.headers.get("x-acarsh-user-id"), "77");
      assert.equal(request.headers.get("x-acarsh-role-id"), "2");
      assert.equal(request.headers.get("x-acarsh-user-name"), "Sales User");
    }
    for (const request of portalRequests) {
      assert.equal(request.headers.get("x-acarsh-internal-token"), null);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
