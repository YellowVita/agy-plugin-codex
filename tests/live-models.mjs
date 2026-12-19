// Optional account-backed check. Only synthetic prompts in an empty project.
import { connect } from "./client.mjs";
import { makeTempDir, chooseModel } from "./helpers.mjs";
import { rmSync } from "node:fs";
import assert from "node:assert/strict";
const cwd = makeTempDir("agy-models-");
const { call, close } = await connect(cwd, { AGY_ALLOWED_ROOTS: cwd });
try {
  const catalog = await call("models");
  console.log(catalog);
  const options = chooseModel(catalog);
  if (!options) {
    console.log("SKIP: no model with selectable reasoning effort was found.");
  } else {
    await exercise(options);
  }
} finally {
  await close();
  rmSync(cwd, { recursive: true, force: true });
}

async function exercise(options) {
  const job = await call("start", { ...options, prompt: "Use no tools. Reply only with LIME47." });
  async function verify({ taskId }) {
    for (let i = 0; i < 6; i++) {
      const r = await call("wait", { taskId, timeoutMs: 15000 });
      if (["queued", "starting", "running"].includes(r.state)) continue;
      assert.equal(r.state, "succeeded", r.error);
      assert.equal(r.model, options.model);
      assert.equal(r.effort, options.effort);
      assert.match(r.result, /LIME47/);
      return;
    }
    throw Error("Live test timed out");
  }
  await verify(job);
  await verify(await call("reply", { sessionId: job.sessionId, prompt: "Without tools, repeat your answer." }));
  console.log("ACP model selection, effort and follow-up passed", options);
}
