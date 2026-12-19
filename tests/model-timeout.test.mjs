import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "./client.mjs";
import { ROOT, makeTempDir } from "./helpers.mjs";

test("a stalled model probe can be cancelled by the MCP client", { timeout: 45000 }, async () => {
  const home = makeTempDir("agy-timeout-");
  const cwd = join(home, "project");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "stall-model"), "");
  const { client, close } = await connect(cwd, { HOME: home, AGY_BIN: join(ROOT, "tests/fake-acp.mjs") });
  try {
    const controller = new AbortController();
    const probe = client.callTool({ name: "agy_models", arguments: {} }, undefined, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("user cancelled")), 500);
    await assert.rejects(probe, /user cancelled/);
  } finally {
    await close();
    rmSync(home, { recursive: true, force: true });
  }
});
