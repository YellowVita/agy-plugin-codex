import { readSettings, settingValue, agentModeValue, parsePayload } from "../scripts/agy-output.mjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import manifest from "../plugin.json" with { type: "json" };
import { Tasks } from "./tasks.js";
import { Session } from "./acp.js";
import { gitRoot, Review } from "./reviews.js";
import { bin, fail, message, plugin, projects, run, shutdown, warning } from "./runtime.js";

const mcp = new McpServer({ name: "agy", version: manifest.version });
const auth = projects(mcp);
const tasks = new Tasks(auth);
const cwd = z
  .string()
  .min(1)
  .optional()
  .describe("Defaults to the Codex project. Optional absolute subdirectory.");
const taskId = z.string().uuid();
const prompt = z.string().trim().min(1).max(100000);
const requestId = z.string().min(1).max(128).optional();
const readMode = z.enum(["read", "strict-read"]);
const mode = z.enum(["read", "strict-read", "write"]).default("read");

function tool<S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  handler: (input: z.output<z.ZodObject<S>>, signal: AbortSignal) => Promise<unknown>,
) {
  const inputSchema = z.strictObject(shape);
  mcp.registerTool<z.ZodType, typeof inputSchema>(name, { description, inputSchema }, async (args, extra) => {
    try {
      const result = await handler(inputSchema.parse(args), extra.signal);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text" as const, text: message(e) }] };
    }
  });
}

async function check(dir: string, signal: AbortSignal) {
  const version = await run(bin, ["--version"], dir, signal, 10000).catch(() => null);
  const match = version?.data.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match || version?.code !== 0) return { installed: false, error: "Check PATH or AGY_BIN" };
  const [major, minor, patch] = match.slice(1).map(Number);
  const supportsLogin = major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 28)));
  const adc = !!process.env.AGY_ADC_AUTH;
  const login =
    supportsLogin && !adc
      ? await run(bin, ["login", "--status"], dir, signal, 10000).catch(() => null)
      : null;
  let acp = false;
  const s = new Session(dir, "read");
  const close = () => s.close();
  const timer = setTimeout(close, 10000);
  shutdown.signal.addEventListener("abort", close);
  signal.addEventListener("abort", close);
  try {
    await s.initialize();
    acp = true;
  } catch {
    /* report independently of auth */
  } finally {
    clearTimeout(timer);
    close();
    signal.removeEventListener("abort", close);
    shutdown.signal.removeEventListener("abort", close);
  }
  let models = "unavailable",
    modelCount = 0;
  try {
    const response = await run(bin, ["--output-format", "json", "models"], dir, signal, 20000);
    if (response.network) models = "network-error";
    const json = parsePayload(response.data);
    if (response.code === 0 && json.status === "SUCCESS" && Array.isArray(json.command?.data?.models)) {
      modelCount = json.command.data.models.length;
      models = modelCount ? "available" : "empty";
    } else if (/network|unreachable|timeout|offline|dns/i.test(JSON.stringify(json.error)))
      models = "network-error";
  } catch (e) {
    if (message(e) === "TIMEOUT") models = "timeout";
  }
  const authentication = adc
    ? "adc-configured"
    : login?.network
      ? "network-error"
      : login?.code === 0
        ? "signed-in"
        : login?.code === 1
          ? "signed-out"
          : "unknown";
  const settings = readSettings();
  return {
    installed: true,
    toolPermission: settingValue(settings, "toolPermission"),
    agentMode: agentModeValue(settings, [major, minor, patch]),
    version: match[0],
    acp,
    authentication,
    models,
    modelCount,
    strictRead: false,
    warning,
  };
}

tool(
  "agy_check",
  "Check agy installation, ACP, login and model availability without a prompt.",
  { cwd },
  async ({ cwd }, signal) => {
    let projectRoot: string | undefined;
    let projectError: string | undefined;
    try {
      projectRoot = await auth(cwd);
    } catch (e) {
      if (cwd) throw e;
      projectError = message(e);
    }
    return {
      ...(await check(projectRoot ?? plugin, signal)),
      rootsConfigured: !!projectRoot || projectError?.startsWith("PROJECT_REQUIRED") === true,
      projectRoot,
      projectError,
    };
  },
);
tool(
  "agy_start",
  "Queue an independent agy task. Read is advisory. Only select write for explicitly requested edits.",
  { cwd, prompt, model: z.string().min(1).optional(), mode, requestId },
  async (input) => tasks.start({ ...input, cwd: await auth(input.cwd) }),
);
tool("agy_status", "Inspect one task without waiting.", { taskId }, async (a) => tasks.status(a.taskId));
tool(
  "agy_wait",
  "Wait for a result. Expiry does not cancel the task.",
  { taskId, timeoutMs: z.number().int().min(0).max(30000).default(10000) },
  async (a, s) => tasks.wait(a.taskId, a.timeoutMs, s),
);
tool(
  "agy_reply",
  "Continue an idle conversation in its original project and mode.",
  { sessionId: z.string().uuid(), prompt, requestId },
  async (a) => tasks.reply(a.sessionId, a.prompt, a.requestId),
);
tool("agy_cancel", "Stop one task. Other sessions continue.", { taskId }, async (a) =>
  tasks.cancel(a.taskId),
);
tool(
  "agy_list",
  "List tasks from this server in allowed projects.",
  {
    state: z
      .enum(["queued", "starting", "running", "cancelling", "cancelled", "failed", "succeeded"])
      .optional(),
  },
  async (a) => tasks.list(a.state),
);
tool(
  "agy_review",
  "Preview local Git files or queue a review of a fixed snapshot. Read is advisory.",
  {
    cwd,
    base: z.string().min(1).optional(),
    staged: z.boolean().optional(),
    focus: z.string().max(8192).optional(),
    dryRun: z.boolean().optional(),
    mode: readMode.default("read"),
    requestId,
  },
  async ({ cwd, mode, requestId, ...review }) => {
    if (review.base && review.staged) fail("CONFLICTING_SCOPE");
    const root = await gitRoot(await auth(cwd), auth);
    if (review.dryRun) return new Review(root, review).prepare();
    return tasks.start({ cwd: root, mode, requestId, review });
  },
);

let closing = false;
function stop() {
  if (closing) return;
  closing = true;
  void tasks.close().finally(() => process.exit(0));
}
mcp.server.onclose = stop;
process.stdin.once("end", stop);
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.once(signal, stop);
await mcp.connect(new StdioServerTransport());
