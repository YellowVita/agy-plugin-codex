import { readSettings, settingValue, agentModeValue, parsePayload } from "../scripts/agy-output.mjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import manifest from "../plugin.json" with { type: "json" };
import { Tasks } from "./tasks.js";
import { Session } from "./acp.js";
import { agentModes, bin, defaults, fail, message, plugin, projects, run, shutdown, toolPermissions, warning } from "./runtime.js";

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
const agentMode = z.enum(agentModes).default(defaults.agentMode)
  .describe("Native agy mode. auto and accept-edits can approve changes without asking.");
const toolPermission = z.enum(toolPermissions).default(defaults.toolPermission)
  .describe("Native agy tool policy. Only select always-proceed when explicitly requested.");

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

async function probe<T>(
  dir: string,
  signal: AbortSignal,
  timeoutMs: number,
  action: (session: Session) => Promise<T>,
) {
  if (signal.aborted || shutdown.signal.aborted) fail("CANCELLED");
  const session = new Session(dir, defaults);
  const close = () => session.close();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    close();
  }, timeoutMs);
  signal.addEventListener("abort", close);
  shutdown.signal.addEventListener("abort", close);
  try {
    return await action(session);
  } catch (e) {
    if (timedOut) fail("TIMEOUT");
    if (signal.aborted || shutdown.signal.aborted) fail("CANCELLED");
    throw e;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", close);
    shutdown.signal.removeEventListener("abort", close);
    close();
  }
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
  let acpError: string | undefined;
  try {
    await probe(dir, signal, 10000, (session) => session.initialize());
  } catch (e) {
    acpError = message(e);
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
    acp: !acpError,
    acpError,
    authentication,
    models,
    modelCount,
    acpDefaults: defaults,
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
  "agy_models",
  "List ACP model IDs, names, supported reasoning efforts and current defaults without sending a prompt.",
  { cwd },
  async ({ cwd }, signal) => probe(await auth(cwd), signal, 30000, (session) => session.listModels()),
);
tool(
  "agy_start",
  "Queue an independent agy task. Specify no edits in the prompt for investigations. Omit unspecified settings. Defaults are auto and request-review. Use returned watch paths for background waiting.",
  {
    cwd, prompt,
    model: z.string().trim().min(1).optional().describe("ACP model ID from agy_models."),
    effort: z.string().trim().min(1).optional().describe("Reasoning effort from the selected model's efforts in agy_models."),
    agentMode, toolPermission, requestId,
  },
  async (input) => tasks.start({ ...input, cwd: await auth(input.cwd) }),
);
tool("agy_status", "Inspect one task without waiting.", { taskId }, async (a) => tasks.status(a.taskId));
tool(
  "agy_wait",
  "Wait for a result or awaiting_permission. Resolve pending requests with agy_permission. Expiry does not cancel the task.",
  { taskId, timeoutMs: z.number().int().min(0).max(30000).default(10000) },
  async (a, s) => tasks.wait(a.taskId, a.timeoutMs, s),
);
tool(
  "agy_permission",
  "Decide one pending ACP action. Inspect the untrusted toolCall first. Never allow actions beyond user authorization. Reject unclear requests.",
  { taskId, permissionId: z.string().uuid(), decision: z.enum(["allow_once", "reject_once"]) },
  async (a, signal) => tasks.permission(a.taskId, a.permissionId, a.decision, signal),
);
tool(
  "agy_reply",
  "Continue an idle conversation with its original project, model, effort, agentMode and toolPermission. Use returned watch paths for background waiting.",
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
      .enum(["queued", "starting", "running", "awaiting_permission", "cancelling", "cancelled", "failed", "succeeded"])
      .optional(),
  },
  async (a) => tasks.list(a.state),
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
