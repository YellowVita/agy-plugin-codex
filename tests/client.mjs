import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { ROOT } from "./helpers.mjs";

export async function connect(cwd, env = {}, roots, script = join(ROOT, "plugins/agy/dist/server.mjs")) {
  if (env.AGY_BIN && !env.HOME) throw Error("Fake agy requires an isolated HOME");
  const client = new Client(
    { name: "integration", version: "1" },
    { capabilities: roots ? { roots: {} } : {} },
  );
  if (roots)
    client.setRequestHandler(ListRootsRequestSchema, () => ({
      roots: roots.map((p) => ({ uri: pathToFileURL(p).href })),
    }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [script],
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name: "agy_" + name, arguments: args });
    if (r.isError) throw Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  return { client, call, transport, close: () => client.close() };
}
