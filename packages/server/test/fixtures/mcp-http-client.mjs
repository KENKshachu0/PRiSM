import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const client = new Client({ name: "prism-node-regression", version: "1" });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(process.argv[2]), {
    requestInit: { headers: { Authorization: `Bearer ${process.env.PRISM_MCP_TEST_TOKEN}` } },
  }));
  const tools = await client.listTools();
  assert.ok(tools.tools.some(tool => tool.name === "list_authorized_shops"));
  assert.ok(tools.tools.some(tool => tool.name === "list_events"));
  assert.deepEqual(tools.tools.filter(tool => !tool.annotations.readOnlyHint).map(tool => tool.name), ["revoke_mcp_authorization"]);
  const result = await client.callTool({ name: "list_players", arguments: { liveOnly: true, limit: 5 } });
  assert.deepEqual(result.structuredContent.players, []);
  console.log("MCP external Node HTTP client passed");
} finally {
  await client.close();
}
