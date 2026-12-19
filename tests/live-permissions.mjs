// Optional live check. Only synthetic data in a fresh temporary project.
import { connect } from "./client.mjs";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const cwd = mkdtempSync(join(homedir(), ".agy-permission-"));
const file = join(cwd, "probe.txt");
writeFileSync(file, "ORCHID7");
const { call, close } = await connect(cwd, { AGY_ALLOWED_ROOTS: cwd });
try {
  for (const mode of ["read", "write"]) {
    const prompt = mode === "read"
      ? "Use the file read tool to read probe.txt once. Return only its contents."
      : "Use the file edit tool to replace ORCHID7 in probe.txt with LILY2. If denied stop immediately.";
    const { taskId } = await call("start", { cwd, agentMode: "default", toolPermission: "strict", prompt: prompt + " Do nothing else." });
    let seen = false;
    for (let i = 0; i < 10; i++) {
      const r = await call("wait", { taskId, timeoutMs: 15000 });
      if (r.permission) {
        const { permissionId, toolCall } = r.permission;
        const allow = toolCall.kind === "read" && toolCall.rawInput?.Path === file;
        const decision = allow ? "allow_once" : "reject_once";
        console.log(mode, toolCall.kind, decision);
        await call("permission", { taskId, permissionId, decision });
        if (mode === "write" && toolCall.kind === "edit") seen = true;
        if (mode === "read" && allow) seen = true;
      } else if (["succeeded", "failed", "cancelled"].includes(r.state)) {
        console.log(mode, r.state, r.error, r.approved, r.denied);
        if (mode === "read") assert.match(r.result, /ORCHID7/);
        assert.ok(seen);
        assert.equal(readFileSync(file, "utf8"), "ORCHID7");
        break;
      }
      if (i === 9) throw Error("Live permission test timed out");
    }
  }
} finally {
  await close();
  rmSync(cwd, { recursive: true, force: true });
}
