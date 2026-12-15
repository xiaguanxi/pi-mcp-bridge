// 测试用的最小 stdio MCP 服务器：echo 工具、返回图片的工具、一个资源。
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "fake", version: "1" }, instructions: "Fake server for tests." });
    case "tools/list":
      return reply({
        tools: [
          { name: "echo", description: "Echo the arguments back\nsecond line", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
          { name: "picture", description: "Return a tiny PNG", inputSchema: { type: "object" } },
          { name: "fail", description: "Always fails", inputSchema: { type: "object" } },
        ],
      });
    case "tools/call": {
      const { name, arguments: args } = msg.params;
      if (name === "echo") return reply({ content: [{ type: "text", text: JSON.stringify({ got: args, env: process.env.FAKE_ENV ?? null }) }] });
      if (name === "picture") return reply({ content: [{ type: "text", text: "here" }, { type: "image", data: PNG, mimeType: "image/png" }] });
      if (name === "fail") return reply({ content: [{ type: "text", text: "nope" }], isError: true });
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool ${name}` } });
    }
    case "resources/read":
      return reply({ contents: [{ uri: msg.params.uri, mimeType: "text/plain", text: `resource ${msg.params.uri}` }] });
    default:
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not found" } });
  }
});
