// One invocation per event. Only MCP may disclose or decide the actual request.
import { lstatSync, watch, writeSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

const directories = process.argv.slice(2);
const watchers = [];
const health = setInterval(check, 3000);
let done = false;

function close() {
  done = true;
  clearInterval(health);
  for (const watcher of watchers) watcher.close();
}

function unavailable() {
  if (done) return;
  close();
  writeSync(2, "WATCH_UNAVAILABLE\n");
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
      }
    }
    if (ready.length) {
      close();
      // The sandbox may disallow opening inherited descriptors as sockets.
      writeSync(1, (directories.length === 1 ? "AGY_READY" : "AGY_READY " + ready.join(" ")) + "\n");
    }
  } catch {
    unavailable();
  }
}

try {
  if (!directories.length) throw Error();
  for (const directory of directories) {
    if (!isAbsolute(directory) || !/^agy-watch-[a-zA-Z0-9]{6}$/.test(basename(directory))) throw Error();
    watchers.push(watch(directory, check).on("error", unavailable));
  }
  // Subscribe before checking so even events during startup are observed.
  check();
} catch {
  unavailable();
}
