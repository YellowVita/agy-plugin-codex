import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plugin, shutdown } from "./runtime.js";

// The sandbox can see files but not necessarily the server PID. Keep one
// pipe open for the lifetime of this MCP server, shared by all its tasks.
let root: string | undefined;
const active = new Set<() => void>();
function signalRoot() {
  if (root) return root;
  const dir = mkdtempSync(join(tmpdir(), "agy-signals-"));
  const helper = spawn(process.execPath, [join(plugin, "scripts", "agy-watch-cleanup.mjs"), dir], {
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
  });
  const lost = () => {
    if (root !== dir) return;
    root = undefined;
    for (const close of active) close();
    try { rmdirSync(dir); } catch { /* best effort */ }
  };
  helper.stdin.on("error", lost);
  helper.on("error", lost);
  helper.once("exit", lost);
  root = dir;
  return root;
}

// A level-triggered signal survives a late subscriber. Keep all content and
// authority on the MCP connection. Never recursively delete a watch directory.
export function createWatch() {
  let directory: string;
  try {
    directory = mkdtempSync(join(signalRoot(), "agy-watch-"));
  } catch {
    return undefined;
  }
  const marker = join(directory, "ready");
  let ready = false;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    active.delete(close);
    try { rmdirSync(marker); } catch { /* absent or inaccessible */ }
    try { rmdirSync(directory); } catch { /* best effort */ }
    if (shutdown.signal.aborted && !active.size && root) {
      try { rmdirSync(root); } catch { /* cleanup helper may have exited */ }
    }
  }
  active.add(close);
  return {
    info: { script: join(plugin, "scripts", "agy-watch.mjs"), directory },
    update(next: boolean) {
      if (closed || next === ready) return;
      try {
        if (next) mkdirSync(marker, { mode: 0o700 });
        else rmdirSync(marker);
        ready = next;
      } catch {
        close();
      }
    },
    close,
  };
}
