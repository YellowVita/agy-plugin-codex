// Optional model check. Only synthetic text is sent from an empty temporary project.
import { connect } from "./client.mjs";
import { makeTempDir } from "./helpers.mjs";
import { rmSync } from "node:fs";
import assert from "node:assert/strict";
const cwd = makeTempDir("agy-live-");
const { call, close } = await connect(cwd, { AGY_ALLOWED_ROOTS: cwd }, undefined, process.argv[2]);
try {
  const prompt = "Do not use any tools. Remember the marker ORCHID7 and respond with only OK.";
  const a = await call("start", { cwd, prompt });
  const b = await call("start", { cwd, prompt: "Use no tools. Write a short poem about clouds." });
  const wait = async ({ taskId }) => {
    for (let i = 0; i < 6; i++) {
      const r = await call("wait", { taskId, timeoutMs: 15000 });
      if (["succeeded", "cancelled", "failed"].includes(r.state)) return r;
    }
    throw Error("Live test timed out");
  };
  await new Promise((r) => setTimeout(r, 500));
  await call("cancel", { taskId: b.taskId });
  assert.equal((await wait(b)).state, "cancelled");
  const first = await wait(a);
  assert.equal(first.state, "succeeded", first.error);
  const next = await call("reply", {
    sessionId: a.sessionId,
    prompt: "Without tools, repeat the marker I gave you, nothing else.",
  });
  const result = await wait(next);
  assert.equal(result.state, "succeeded", result.error);
  assert.match(result.result, /ORCHID7/);
  console.log("Live ACP parallel start, cancel, and follow-up passed");
} finally {
  await close();
  rmSync(cwd, { recursive: true, force: true });
}
