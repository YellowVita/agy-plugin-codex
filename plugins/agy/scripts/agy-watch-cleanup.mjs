// One private directory per server. The pipe reaches EOF even on SIGKILL.
// Remove only known empty signal directories, never recursively or via symlinks.
import { lstatSync, readdirSync, rmdirSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

const root = process.argv[2];
if (!root || !isAbsolute(root) || !/^agy-signals-[a-zA-Z0-9]{6}$/.test(basename(root))) process.exit(1);

function cleanup() {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^agy-watch-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const dir = join(root, entry.name);
    try { rmdirSync(join(dir, "ready")); } catch { /* absent or inaccessible */ }
    try { rmdirSync(dir); } catch { /* already removed or not empty */ }
  }
  try { rmdirSync(root); } catch { /* best effort */ }
}

process.stdin.once("close", cleanup);
process.stdin.resume();
