// Offline Codex discovery test with an isolated marketplace and a fake agy.
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { mkdtempSync, rmSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { ROOT } from "./helpers.mjs";
import { connect } from "./client.mjs";

const home = mkdtempSync(join(tmpdir(), "agy smoke "));
const cwd = join(home, "sample project");
mkdirSync(cwd);
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  CODEX_HOME: join(home, ".codex"),
  AGY_BIN: join(ROOT, "tests/fake-acp.mjs"),
};
delete env.AGY_ALLOWED_ROOTS;
delete env.AGY_PLUGIN_ROOT;
const codex = (...args) => execFileSync("codex", args, { cwd, env, encoding: "utf8", timeout: 30000 });
try {
  mkdirSync(env.CODEX_HOME);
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
    assert.equal(Object.keys(server.tools).length, 9);
    const skills = await request(3, "skills/list", { cwds: [cwd] });
    assert.equal(
      skills.data.flatMap((d) => d.skills).filter((s) => s.enabled && s.name.startsWith("agy:")).length,
      2,
    );
    // Start two independent threads from one app-server, without a roots override.
    const projects = [join(home, "project A"), join(home, "project B")];
    const ids = [];
    let seq = 4;
    for (const project of projects) {
      mkdirSync(project);
      const { thread } = await request(seq++, "thread/start", { cwd: project, ephemeral: true });
      ids.push(thread.id);
    }
    async function invoke(index, tool, args) {
      const result = await request(seq++, "mcpServer/tool/call", {
        threadId: ids[index],
        server: "agy",
        tool,
        arguments: args,
      });
      const text = result.content[0].text;
      if (result.isError) throw Error(text);
      return JSON.parse(text);
    }
    const catalog = await invoke(0, "agy_models", {});
    assert.deepEqual(catalog.models.find((m) => m.id === "other").efforts, ["medium", "max"]);
    const { taskId, watch } = await invoke(0, "agy_start", {
      prompt: "permission", agentMode: "plan", toolPermission: "strict", model: "other", effort: "max",
    });
    assert.equal(watch.script, join(realpathSync(installedPath), "scripts/agy-watch.mjs"));
    function waitForEvent() {
      const output = process.platform === "linux"
        ? codex("sandbox", "--", process.execPath, watch.script, watch.directory)
        : execFileSync(process.execPath, [watch.script, watch.directory], { cwd, env, timeout: 8000 });
      assert.equal(output.toString().trim(), "AGY_READY");
    }
    waitForEvent();
    const pending = await invoke(0, "agy_wait", { taskId, timeoutMs: 0 });
    assert.equal(pending.model, "other");
    assert.equal(pending.effort, "max");
    assert.equal(pending.agentMode, "plan");
    assert.equal(pending.toolPermission, "strict");
    assert.equal(pending.state, "awaiting_permission", pending.error);
    await invoke(0, "agy_permission", {
      taskId,
      permissionId: pending.permission.permissionId,
      decision: "reject_once",
    });
    waitForEvent();
    const final = await invoke(0, "agy_wait", { taskId, timeoutMs: 0 });
    assert.equal(final.result, "no");
    assert.equal(final.denied, 1);
    for (const i of [0, 1, 0]) {
      const job = await invoke(i, "agy_start", { prompt: "cwd" });
      assert.equal(job.agentMode, undefined);
      assert.equal(job.toolPermission, undefined);
      const result = await invoke(i, "agy_wait", { taskId: job.taskId });
      assert.equal(result.result, realpathSync(projects[i]));
      await assert.rejects(
        invoke(i, "agy_start", { cwd: realpathSync(projects[1 - i]), prompt: "outside" }),
        /OUTSIDE_PROJECT/,
      );
    }
  } finally {
    app.kill();
    await exited;
    clearTimeout(timer);
  }
  const { call, close, transport } = await connect(
    cwd,
    { HOME: home, AGY_BIN: env.AGY_BIN, RECORD: join(home, "record") },
    undefined,
    join(installedPath, "dist/server.mjs"),
  );
  try {
    const { taskId } = await call("start", { prompt: "demo" });
    assert.equal((await call("wait", { taskId })).result, "demo 1");
    if (process.platform === "linux") {
      const { watch } = await call("start", { prompt: "wait" });
      // Signal once the watcher has subscribed so early PID lookup failure
      // cannot be mistaken for successful detection of the server exit.
      const runner = `
        import { pathToFileURL } from "node:url";
        await import(pathToFileURL(process.argv[1]).href);
        import { writeSync } from "node:fs";
        if (!process.exitCode) writeSync(1, "subscribed\\n");
      `;
      const watcher = spawn("codex", ["sandbox", "--", process.execPath, "--input-type=module",
        "-e", runner, watch.script, watch.directory], { cwd, env, timeout: 10000 });
      const ended = once(watcher, "exit");
      let errors = "";
      watcher.stderr.on("data", (chunk) => { errors += chunk; });
      const output = createInterface({ input: watcher.stdout })[Symbol.asyncIterator]();
      assert.equal((await output.next()).value, "subscribed", errors);
      process.kill(transport.pid, "SIGKILL");
      const [code] = await ended;
      assert.equal(code, 1, errors);
      assert.match(errors, /WATCH_UNAVAILABLE/);
    }
  } finally {
    await close();
  }
  console.log("Codex cache smoke test passed");
} finally {
  rmSync(home, { recursive: true, force: true });
}
