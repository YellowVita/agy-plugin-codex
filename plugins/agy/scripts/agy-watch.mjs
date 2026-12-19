// One invocation per event. Only MCP may disclose or decide the actual request.
import { lstatSync, rmdirSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const directories = process.argv.slice(2);
const watchers = [];
const timer = setTimeout(unavailable, 12 * 60_000);
const health = setInterval(check, 3000);
let done = false;

function close() {
  done = true;
  clearTimeout(timer);
  clearInterval(health);
  for (const watcher of watchers) watcher.close();
}

function unavailable() {
  if (done) return;
  close();
  console.error("WATCH_UNAVAILABLE");
  process.exitCode = 1;
}

function check() {
  if (done) return;
  try {
    const ready = [];
    for (const [index, directory] of directories.entries()) {
      const info = lstatSync(directory);
      if (!info.isDirectory()) throw Error();
      if (lstatSync(join(directory, "ready"), { throwIfNoEntry: false })?.isDirectory()) {
        ready.push(index + 1);
      } else if (Date.now() - info.mtimeMs > 15000) {
        // Five missed heartbeats. Only attempt to remove an empty local temp
        // directory. Read-only sandboxes may leave cleanup to the OS.
        if (dirname(directory) === resolve(tmpdir())) {
          try { rmdirSync(directory); } catch { /* best effort */ }
        }
        return unavailable();
      }
    }
    if (ready.length) {
      close();
      console.log(directories.length === 1 ? "AGY_READY" : "AGY_READY " + ready.join(" "));
    }
  } catch {
    unavailable();
  }
}

try {
  if (!directories.length) throw Error();
  for (const directory of directories) {
    if (!isAbsolute(directory) || !/^agy-watch-[a-zA-Z0-9]{6}$/.test(basename(directory)))
      throw Error();
    watchers.push(watch(directory, check).on("error", unavailable));
  }
  // Subscribe before checking so even events during startup are observed.
  check();
} catch {
  unavailable();
}
