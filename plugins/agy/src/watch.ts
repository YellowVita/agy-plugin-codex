import { lutimesSync, mkdirSync, mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plugin } from "./runtime.js";

// A level-triggered signal survives a late subscriber. Keep all content and
// authority on the MCP connection. Never recursively delete a watch directory.
export function createWatch() {
  let directory: string;
  try {
    directory = mkdtempSync(join(tmpdir(), "agy-watch-"));
  } catch {
    return undefined;
  }
  const marker = join(directory, "ready");
  let ready = false;
  let closed = false;
  // PID namespaces can differ between the MCP server and the terminal.
  // Refresh only pending jobs. A completed marker stays valid until pruning.
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      lutimesSync(directory, now, now);
    } catch {
      close();
    }
  }, 3000).unref();
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    try { rmdirSync(marker); } catch { /* absent or inaccessible */ }
    try { rmdirSync(directory); } catch { /* best effort */ }
  }
  return {
    info: { script: join(plugin, "scripts", "agy-watch.mjs"), directory },
    finish() {
      clearInterval(heartbeat);
      this.update(true);
    },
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
