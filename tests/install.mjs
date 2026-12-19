// Offline Codex discovery test with an isolated marketplace and a fake agy.
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { ROOT } from "./helpers.mjs";
import { connect } from "./client.mjs";

const home = mkdtempSync(join(homedir(), ".agy smoke "));
const cwd = join(home, "sample project");
mkdirSync(cwd);
const env = {
  ...process.env,
  CODEX_HOME: home,
  AGY_BIN: join(ROOT, "tests/fake-acp.mjs"),
};
delete env.AGY_ALLOWED_ROOTS;
delete env.AGY_PLUGIN_ROOT;
const codex = (...args) => execFileSync("codex", args, { cwd, env, encoding: "utf8", timeout: 30000 });
try {
  codex("plugin", "marketplace", "add", ROOT);
  const { installedPath } = JSON.parse(codex("plugin", "add", "agy@yellowvita", "--json"));
  const app = spawn("codex", ["app-server"], { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(app, "exit");
  const lines = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
  const timer = setTimeout(() => app.kill("SIGKILL"), 30000);
  async function request(id, method, params) {
    app.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    while (true) {
      const { value, done } = await lines.next();
      if (done) throw Error("Codex exited during " + method);
      const r = JSON.parse(value);
      if (r.id === id) {
        assert.ok(!r.error, JSON.stringify(r.error));
        return r.result;
      }
    }
  }
  try {
    await request(1, "initialize", { clientInfo: { name: "agy_smoke", version: "1" } });
    app.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\n");
    const { data } = await request(2, "mcpServerStatus/list", {});
    const server = data.find((s) => s.name === "agy");
    assert.ok(server && !server.toolsError, server?.toolsError);
    assert.equal(Object.keys(server.tools).length, 8);
    const skills = await request(3, "skills/list", { cwds: [cwd] });
    assert.equal(
      skills.data.flatMap((d) => d.skills).filter((s) => s.enabled && s.name.startsWith("agy:")).length,
      3,
    );
    // Start two independent threads from one app-server, without a roots override.
    const projects = [join(home, "project A"), join(home, "project B")];
    const ids = [];
    let seq = 4;
    for (const [index, project] of projects.entries()) {
      mkdirSync(project);
      execFileSync("git", ["init", "-q"], { cwd: project });
      writeFileSync(join(project, "sample-" + index), "fixture");
      const { thread } = await request(seq++, "thread/start", { cwd: project, ephemeral: true });
      ids.push(thread.id);
    }
    async function preview(index, args = {}) {
      const result = await request(seq++, "mcpServer/tool/call", {
        threadId: ids[index],
        server: "agy",
        tool: "agy_review",
        arguments: { dryRun: true, ...args },
      });
      const text = result.content[0].text;
      if (result.isError) throw Error(text);
      return JSON.parse(text);
    }
    for (const i of [0, 1, 0]) {
      assert.deepEqual((await preview(i)).files, ["sample-" + i]);
      await assert.rejects(preview(i, { cwd: realpathSync(projects[1 - i]) }), /OUTSIDE_PROJECT/);
    }
  } finally {
    app.kill();
    await exited;
    clearTimeout(timer);
  }
  const { call, close } = await connect(
    cwd,
    { AGY_BIN: env.AGY_BIN, RECORD: join(home, "record") },
    undefined,
    join(installedPath, "dist/server.mjs"),
  );
  try {
    const { taskId } = await call("start", { prompt: "demo" });
    assert.equal((await call("wait", { taskId })).result, "demo 1");
  } finally {
    await close();
  }
  console.log("Codex cache smoke test passed");
} finally {
  rmSync(home, { recursive: true, force: true });
}
