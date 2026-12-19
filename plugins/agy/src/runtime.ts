import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export const bin = process.env.AGY_BIN || "agy";
export const plugin = fileURLToPath(new URL("../", import.meta.url));
export const detached = process.platform !== "win32";
export class Failure extends Error {}
export function fail(reason: string): never {
  throw new Failure(reason);
}
export const message = (e: unknown) => (e instanceof Failure ? e.message : "EXECUTION_FAILED");
export const agentModes = ["default", "auto", "accept-edits", "plan"] as const;
export const toolPermissions = ["strict", "request-review", "proceed-in-sandbox", "always-proceed"] as const;
export type SessionOptions = {
  agentMode: (typeof agentModes)[number];
  toolPermission: (typeof toolPermissions)[number];
};
export const defaults = { agentMode: "auto", toolPermission: "request-review" } as const;
export const warning = "No mode guarantees read-only access. Auto-approved actions bypass ACP permission requests.";

// Pin both the target and the directory identity. A rename followed by a new
// directory at the same path must not transfer permissions or session state.
export function directoryId(dir: string) {
  const info = statSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!info?.isDirectory()) fail("PROJECT_CHANGED");
  return info.dev + ":" + info.ino;
}

function pin(dir: string) {
  if (!path.isAbsolute(dir)) return null;
  try {
    const target = realpathSync(dir);
    return { target, identity: directoryId(target) };
  } catch {
    return null;
  }
}

function inside(dir: string, root: string) {
  const rel = path.relative(root, dir);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}
async function canonical(dir: string) {
  if (!path.isAbsolute(dir)) fail("ABSOLUTE_PATH_REQUIRED");
  const value = await realpath(dir).catch(() => fail("INVALID_DIRECTORY"));
  if (!(await stat(value)).isDirectory()) fail("INVALID_DIRECTORY");
  return value;
}

// Capture the transport's working directory once. A tool argument never grants access.
function detectProject() {
  try {
    const cwd = realpathSync(process.cwd());
    if (
      cwd === path.parse(cwd).root ||
      cwd === realpathSync(homedir()) ||
      inside(cwd, realpathSync(plugin))
    ) {
      return undefined;
    }
    return cwd;
  } catch {
    return undefined;
  }
}

const startupProject = detectProject();
const startupId = startupProject && directoryId(startupProject);

export function projects(mcp: McpServer) {
  const localRoots = (process.env.AGY_ALLOWED_ROOTS || "").split(path.delimiter).filter(Boolean);
  const pinned = new Map(localRoots.map((dir) => [dir, pin(dir)]));
  return async (dir?: string) => {
    const groups: string[][] = [];
    if (localRoots.length) groups.push(localRoots);
    if (mcp.server.getClientCapabilities()?.roots) {
      const result = await mcp.server.listRoots({}, { timeout: 5000 }).catch(() => fail("ROOTS_UNAVAILABLE"));
      groups.push(result.roots.filter((r) => r.uri.startsWith("file:")).map((r) => fileURLToPath(r.uri)));
    }
    // Observe additions/removals on every listRoots, but never retarget a
    // previously seen URI for the lifetime of this MCP connection.
    for (const roots of groups)
      for (const root of roots) {
        if (!pinned.has(root)) pinned.set(root, pin(root));
      }
    if (!startupProject && !groups.length)
      fail("NO_ROOTS: open a project in Codex or configure explicit roots");
    const requested = dir ?? startupProject;
    if (!requested) fail("PROJECT_REQUIRED: specify cwd under an allowed root");
    if (startupProject && directoryId(startupProject) !== startupId) fail("PROJECT_CHANGED");
    const cwd = await canonical(requested);
    // Never re-resolve the trusted boundary through a replacement symlink.
    if (startupProject && !inside(cwd, startupProject)) fail("OUTSIDE_PROJECT");
    for (const roots of groups) {
      const allowed = roots.some((dir) => {
        const initial = pinned.get(dir);
        if (!initial || !inside(cwd, initial.target)) return false;
        const current = pin(dir);
        return current?.target === initial.target && current.identity === initial.identity;
      });
      if (!allowed) fail("OUTSIDE_PROJECT");
    }
    return cwd;
  };
}
export type Authorize = ReturnType<typeof projects>;

export function kill(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL") {
  if (!child.pid) return;
  try {
    if (detached) process.kill(-child.pid, signal);
    else if (child.exitCode === null && !child.signalCode)
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }).on("error", () =>
        child.kill(),
      );
  } catch {
    if (child.exitCode === null && !child.signalCode) child.kill(signal);
  }
}

// No inherited Git overrides, shell interpolation, or child diagnostics on MCP stdout.
export const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
export const shutdown = new AbortController();
export async function run(cmd: string, args: string[], cwd: string, signal?: AbortSignal, timeout = 30000) {
  if (signal?.aborted || shutdown.signal.aborted) fail("CANCELLED");
  const child = spawn(cmd, args, {
    cwd,
    env,
    detached,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let network = false;
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    if (/network|unreachable|timed? ?out|offline|dns|ENOTFOUND|ECONNREFUSED|no such host/i.test(chunk))
      network = true;
  });
  let data = "",
    error = "";
  let drain: NodeJS.Timeout | undefined;
  child.once("exit", () => {
    if (detached) kill(child);
    // A detached descendant can keep stdout/stderr open after its parent exits.
    drain = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, 1000);
  });
  const stop = (reason: string) => {
    error = reason;
    if (child.exitCode === null && !child.signalCode) kill(child);
  };
  const abort = () => stop("CANCELLED");
  const timer = setTimeout(() => stop("TIMEOUT"), timeout);
  signal?.addEventListener("abort", abort, { once: true });
  shutdown.signal.addEventListener("abort", abort, { once: true });
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    if (error) return;
    data += chunk;
    if (data.length > 4 * 1024 * 1024) stop("OUTPUT_LIMIT");
  });
  try {
    const code = await new Promise<number | null>((resolve) => {
      child.once("error", () => {
        error = "SPAWN_FAILED";
      });
      child.once("close", resolve);
    });
    if (error) fail(error);
    return { code, data, network };
  } finally {
    clearTimeout(timer);
    clearTimeout(drain);
    signal?.removeEventListener("abort", abort);
    shutdown.signal.removeEventListener("abort", abort);
  }
}
