// Run synchronous Git operations outside the MCP event loop. Never emit file contents.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { collect } from "./review.mjs";

try {
  const { base, staged, dryRun, file } = JSON.parse(process.argv[2]);
  const cwd = process.cwd();
  const { head, target, files, omitted, diff, before } = collect({
    cwd,
    expectedRoot: cwd,
    base,
    staged,
    dryRun,
  });
  const meta = { head: head || null, target, files, omitted };
  const snapshotId = createHash("sha256").update(JSON.stringify(meta)).update(diff).digest("hex");
  if (file) fs.writeFileSync(file, diff, { mode: 0o600, flag: "wx" });
  const statusId = createHash("sha256").update(before).digest("hex");
  console.log(JSON.stringify({ ...meta, snapshotId, statusId }));
} catch (e) {
  console.log(
    JSON.stringify({ error: e.message === "SNAPSHOT_TOO_LARGE" ? e.message : "GIT_SNAPSHOT_FAILED" }),
  );
  process.exitCode = 1;
}
