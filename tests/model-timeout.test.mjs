// Run the real 30-second deadline in parallel with the other test files.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "./client.mjs";
import { ROOT, makeTempDir } from "./helpers.mjs";

test("a stalled model probe reports TIMEOUT instead of an unsupported model", { timeout: 45000 }, async () => {
  const home = makeTempDir("agy-timeout-");
  const cwd = join(home, "project");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "stall-model"), "");
  const { call, close } = await connect(cwd, { HOME: home, AGY_BIN: join(ROOT, "tests/fake-acp.mjs") });
  try {
    await assert.rejects(call("models"), /TIMEOUT/);
  } finally {
    await close();
    rmSync(home, { recursive: true, force: true });
  }
});
