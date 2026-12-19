import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ROOT } from "./helpers.mjs";

test("local marketplace exposes the three Codex skills and their resources", () => {
  const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");
  const market = JSON.parse(read(".agents/plugins/marketplace.json"));
  const entry = market.plugins.find((plugin) => plugin.name === "agy");
  assert.equal(entry.source.source, "local");
  const root = entry.source.path;
  assert.equal(JSON.parse(read(root, "plugin.json")).name, entry.name);
  for (const name of ["antigravity", "review", "setup"]) {
    const skill = read(root, "skills", name, "SKILL.md");
    assert.ok(skill.startsWith(`---\nname: ${name}\ndescription: `));
    const tool = { antigravity: "agy_start", review: "agy_review", setup: "agy_check" }[name];
    assert.ok(skill.includes(tool));
  }
  assert.deepEqual(JSON.parse(read(root, "mcp.json")), JSON.parse(read(root, ".mcp.json")));
  const server = JSON.parse(read(root, ".mcp.json")).mcpServers.agy;
  assert.equal(server.type, "stdio");
  assert.equal(server.cwd, undefined);
  assert.ok(server.env_vars.includes("CODEX_HOME"));
  assert.ok(read(root, "dist/server.mjs"));
  assert.ok(read(root, "scripts/snapshot.mjs"));
  assert.ok(read(root, "scripts/agy-task.mjs"));
  assert.equal(JSON.parse(read(root, "schemas/review-result.schema.json")).type, "object");
});
