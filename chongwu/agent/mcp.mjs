import { readFileSync } from "node:fs";
import { toolsForScope, validScope } from "./tools.mjs";
import { Server, StdioServerTransport, CallToolRequestSchema, ListToolsRequestSchema } from "../../packages/server/chongwu-mcp-dependencies.mjs";
const scope = validScope(process.env.CW_AGENT_SCOPE) ? process.env.CW_AGENT_SCOPE : "read";

const version = readFileSync(new URL("../../VERSION", import.meta.url), "utf8").trim().replace(/^v/, "");
const server = new Server({ name: "chongwu-canvas", version }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolsForScope(scope) }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await callCanvas(params, signal)) }] };
  } catch (cause) {
    return { isError: true, content: [{ type: "text", text: cause.message }] };
  }
});

async function callCanvas({ name, arguments: args }, signal) {
  const url = process.env.CW_AGENT_URL ?? "";
  const token = process.env.CW_AGENT_TOKEN ?? "";
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(url) || !/^[\w-]{43}$/.test(token)) {
    throw new Error("请在当前画布的助手面板授权这个 MCP 会话。");
  }
  const response = await fetch(`${url}/cw/agent/tool`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name, args }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
    redirect: "error",
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "画布工具调用失败。");
  return body.result;
}

await server.connect(new StdioServerTransport());
