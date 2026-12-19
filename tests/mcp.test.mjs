import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "./client.mjs";
import { ROOT, makeTempDir, chooseModel } from "./helpers.mjs";

async function setup(t, { noRoots = false } = {}) {
  const dir = makeTempDir("agy mcp ");
  const cwd = path.join(dir, "project");
  const plugin = path.join(dir, "cached plugin");
  fs.cpSync(path.join(ROOT, "plugins/agy"), plugin, { recursive: true });
  fs.mkdirSync(cwd);
  const record = path.join(dir, "calls");
  fs.writeFileSync(record, "");
  const calls = () => fs.readFileSync(record, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const env = { HOME: dir, RECORD: record, AGY_BIN: path.join(ROOT, "tests/fake-acp.mjs") };
  const roots = noRoots ? undefined : [cwd];
  const open = () => connect(plugin, env, roots, path.join(plugin, "dist/server.mjs"));
  const conn = await open();
  t.after(async () => {
    await conn.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { call } = conn;
  const start = (prompt, args) => call("start", { cwd, prompt, ...args });
  const wait = ({ taskId }, timeoutMs = 9000) => call("wait", { taskId, timeoutMs });
  const cancel = ({ taskId }) => call("cancel", { taskId });
  const write = (name, data) => fs.writeFileSync(path.join(cwd, name), data);
  return { ...conn, cwd, dir, roots, open, write, start, wait, cancel, calls };
}
async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return;
    await delay(25);
  }
  assert.fail("condition timed out");
}

test("cached server exposes nine tools, diagnoses without roots and refuses unscoped tasks", async (t) => {
  const { client, call, start, calls } = await setup(t, { noRoots: true });
  const tools = (await client.listTools()).tools;
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ["cancel", "check", "list", "models", "permission", "reply", "start", "status", "wait"].map((s) => "agy_" + s),
  );
  const result = await call("check");
  assert.equal(result.acp, true);
  assert.equal(result.authentication, "signed-in");
  assert.equal(result.modelCount, 1);
  await assert.rejects(start("nope"), /NO_ROOTS/);
  assert.ok(!calls().some((c) => c.text));
});

test("rejects escaped roots, parent directories and obsolete or invalid settings before prompting", async (t) => {
  const { start, call, cwd, dir, roots, calls } = await setup(t);
  fs.symlinkSync(dir, path.join(cwd, "outside"));
  await assert.rejects(start("no", { cwd: path.join(cwd, "outside") }), /OUTSIDE_PROJECT/);
  await assert.rejects(start("no", { mode: "strict-read" }));
  await assert.rejects(start("no", { agentMode: "write" }));
  await assert.rejects(start("no", { toolPermission: "auto" }));
  roots[0] = path.join(cwd, "sub");
  fs.mkdirSync(roots[0]);
  await assert.rejects(call("start", { cwd, prompt: "outside" }), /OUTSIDE_PROJECT/);
  assert.deepEqual(calls(), []);
});

test("two sessions, cancellation race, wait timeout, reply and request deduplication", async (t) => {
  const { start, call, calls, wait, cancel } = await setup(t);
  const [a, b] = await Promise.all([start("wait", { requestId: "x" }), start("wait", { requestId: "x" })]);
  assert.deepEqual(a, b);
  await assert.rejects(start("different", { requestId: "x" }), /REQUEST_CONFLICT/);
  const queued = await call("reply", { sessionId: a.sessionId, prompt: "more" });
  await until(() => calls().some((c) => c.text === "wait"));
  assert.equal((await wait(a, 10)).state, "running");
  const other = await start("other", { model: "m" });
  assert.equal((await wait(other)).result, "other 1");
  await cancel(a);
  assert.equal((await wait(a)).state, "cancelled");
  assert.equal((await cancel(a)).state, "cancelled");
  assert.equal((await wait(queued)).error, "SESSION_UNAVAILABLE");
  const input = { sessionId: other.sessionId, prompt: "permission", requestId: "next" };
  const later = await call("reply", input);
  const pending = await wait(later);
  assert.equal(pending.state, "awaiting_permission");
  await call("permission", {
    taskId: later.taskId, permissionId: pending.permission.permissionId, decision: "reject_once",
  });
  const reply = await wait(later);
  assert.equal(reply.denied, 1);
  assert.equal(reply.result, "no");
  assert.equal(calls().filter((c) => c.text === "wait").length, 1);
  for (const s of ["third", "fourth"]) await wait(await start(s));
  assert.deepEqual(await call("reply", input), later);
  const late = await call("reply", { ...input, requestId: "late", prompt: "still here" });
  assert.equal((await wait(late)).result, "still here 3");
  assert.equal((await call("list", { state: "cancelled" })).length, 1);
});

test("failed session, cancellation during startup, forced stop and restart invalidate old sessions", async (t) => {
  const { start, call, calls, wait, cancel, write, cwd, close, open } = await setup(t);
  assert.equal((await wait(await start("crash"))).state, "failed");
  write("stall-open", "");
  const a = await start("never");
  await until(() => calls().filter((c) => c.pid).length === 2);
  await cancel(a);
  assert.equal((await wait(a)).state, "cancelled");
  assert.ok(!calls().some((c) => c.text === "never"));
  fs.unlinkSync(path.join(cwd, "stall-open"));
  const hung = await start("hang");
  await until(() => calls().some((c) => c.text === "hang"));
  await cancel(hung);
  assert.equal((await wait(hung)).state, "cancelled");
  await assert.rejects(call("reply", { sessionId: hung.sessionId, prompt: "no" }), /SESSION_UNAVAILABLE/);
  const job = await start("wait");
  await until(() => calls().some((c) => c.text === "wait"));
  await close();
  await until(() =>
    calls()
      .filter((c) => c.pid)
      .every(({ pid }) => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      }),
  );
  const fresh = await open();
  try {
    await assert.rejects(fresh.call("status", { taskId: job.taskId }), /TASK_UNAVAILABLE/);
    await assert.rejects(
      fresh.call("reply", { sessionId: job.sessionId, prompt: "no" }),
      /SESSION_UNAVAILABLE/,
    );
  } finally {
    await fresh.close();
  }
});

test("explicit agent mode, concurrent replies queue and revoked roots hide results", async (t) => {
  const { roots, start, calls, call, wait } = await setup(t);
  const job = await start("edit", { agentMode: "accept-edits" });
  assert.equal((await wait(job)).state, "succeeded");
  assert.ok(calls().some((c) => c.modeId === "accept-edits"));
  const follow = await call("reply", { sessionId: job.sessionId, prompt: "wait" });
  const queued = await call("reply", { sessionId: job.sessionId, prompt: "again" });
  assert.equal((await wait(queued, 0)).state, "queued");
  roots.length = 0;
  await assert.rejects(wait(follow, 0), /OUTSIDE_PROJECT/);
  assert.deepEqual(await call("list"), []);
});

test("automatic project roots default to the launch directory and stay within configured limits", async (t) => {
  const { cwd, dir } = await setup(t);
  const sub = path.join(cwd, "sub");
  fs.mkdirSync(sub);
  const fake = { HOME: dir, AGY_BIN: path.join(ROOT, "tests/fake-acp.mjs"), RECORD: path.join(dir, "record") };
  const auto = await connect(cwd, fake);
  t.after(() => auto.close());
  const info = await auto.call("check");
  assert.equal(info.rootsConfigured, true);
  assert.equal(info.projectRoot, fs.realpathSync(cwd));
  const job = await auto.call("start", { prompt: "auto" });
  assert.equal((await auto.call("wait", { taskId: job.taskId })).result, "auto 1");
  fs.symlinkSync(dir, path.join(cwd, "outside"));
  await assert.rejects(
    auto.call("start", { cwd: path.join(cwd, "outside"), prompt: "no" }),
    /OUTSIDE_PROJECT/,
  );
  const restricted = await connect(cwd, { ...fake, AGY_ALLOWED_ROOTS: sub }, [cwd]);
  t.after(() => restricted.close());
  await assert.rejects(restricted.call("start", { prompt: "no" }), /OUTSIDE_PROJECT/);
  const allowed = await restricted.call("start", { cwd: sub, prompt: "ok" });
  assert.equal((await restricted.call("wait", { taskId: allowed.taskId })).result, "ok 1");
  const broad = await connect(cwd, { ...fake, AGY_ALLOWED_ROOTS: dir }, [dir]);
  t.after(() => broad.close());
  await assert.rejects(broad.call("start", { cwd: dir, prompt: "no" }), /OUTSIDE_PROJECT/);
});

test("the filesystem root and home are never implicitly authorized", async (t) => {
  const home = makeTempDir("test-home-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const cwd of [path.parse(ROOT).root, home]) {
    const c = await connect(cwd, { HOME: home });
    t.after(() => c.close());
    await assert.rejects(c.call("start", { prompt: "no" }), /NO_ROOTS/);
  }
});

test("configured and MCP roots cannot be redirected by replacing their path", async (t) => {
  const { cwd, dir } = await setup(t);
  const a = path.join(cwd, "allowed"),
    b = path.join(cwd, "other");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const env = { HOME: dir, AGY_BIN: path.join(ROOT, "tests/fake-acp.mjs"), RECORD: path.join(dir, "record") };
  const local = await connect(cwd, { ...env, AGY_ALLOWED_ROOTS: a });
  const remote = await connect(cwd, env, [a]);
  t.after(() => Promise.all([local.close(), remote.close()]));
  for (const c of [local, remote]) {
    await assert.rejects(c.call("start", { cwd: b, prompt: "no" }), /OUTSIDE_PROJECT/);
  }
  fs.renameSync(a, a + "-old");
  fs.symlinkSync(b, a);
  for (const c of [local, remote]) {
    await assert.rejects(c.call("start", { cwd: b, prompt: "no" }), /OUTSIDE_PROJECT/);
  }
});

test("a replacement directory cannot reuse the old ACP working directory", async (t) => {
  const { cwd, call, calls, wait } = await setup(t);
  const sub = path.join(cwd, "work");
  fs.mkdirSync(sub);
  const job = await call("start", { cwd: sub, prompt: "first" });
  assert.equal((await wait(job)).state, "succeeded");
  fs.renameSync(sub, sub + "-old");
  fs.mkdirSync(sub);
  await assert.rejects(call("reply", { sessionId: job.sessionId, prompt: "second" }), /PROJECT_CHANGED/);
  assert.ok(!calls().some((c) => c.text === "second"));
  await assert.rejects(wait(job, 0), /PROJECT_CHANGED/);
  await until(() => {
    try {
      process.kill(calls().find((c) => c.pid).pid, 0);
      return false;
    } catch {
      return true;
    }
  });
});

test("revoked jobs can be stopped without disclosing metadata or results", async (t) => {
  const { roots, call, start, cancel, wait, calls, cwd } = await setup(t);
  const job = await start("wait");
  await until(() => calls().some((c) => c.text === "wait"));
  roots.length = 0;
  const stopped = await cancel(job);
  assert.deepEqual(Object.keys(stopped).sort(), ["state", "taskId"]);
  await assert.rejects(call("status", { taskId: job.taskId }), /OUTSIDE_PROJECT/);
  roots.push(cwd);
  assert.equal((await wait(job)).state, "cancelled");
});

test("ACP parent exit ends the task even if a descendant inherited stdout", async (t) => {
  const { start, wait, cancel } = await setup(t);
  const stuck = await start("wait");
  const crash = await start("orphan-pipe");
  const next = await start("next");
  assert.equal((await wait(crash, 2800)).state, "failed");
  assert.equal((await wait(next, 1500)).result, "next 1");
  await cancel(stuck);
});

test("a successful worker exit releases inherited pipes and drains final data", async (t) => {
  const { start, wait, write, call } = await setup(t);
  const missing = await start("orphan-pipe-zero");
  assert.equal((await wait(missing, 2800)).state, "failed");
  const final = await start("orphan-pipe-final");
  assert.equal((await wait(final, 2800)).result, "final response");
  write("diagnostic-orphan", "");
  const before = Date.now();
  assert.equal((await call("check")).version, "1.6.1");
  assert.ok(Date.now() - before < 4500, "diagnostics waited for descendant");
});

test("cancellation interrupts a blocked ACP write", { skip: process.platform === "win32" }, async (t) => {
  const { start, wait, call, cancel, calls } = await setup(t);
  const first = await start("first");
  assert.equal((await wait(first)).state, "succeeded");
  const pid = calls().find((c) => c.pid).pid;
  process.kill(pid, "SIGSTOP");
  try {
    const { sessionId } = first;
    const job = await call("reply", { sessionId, prompt: "x".repeat(2000000) });
    await until(async () => (await wait(job, 0)).state === "running");
    const queued = await call("reply", { sessionId, prompt: "later" });
    await cancel(job);
    assert.equal((await wait(job, 2000)).state, "cancelled");
    assert.equal((await wait(queued, 2000)).error, "SESSION_UNAVAILABLE");
  } finally {
    try { process.kill(pid, "SIGCONT"); } catch { /* already terminated */ }
  }
});

test("approval views expose inputs and choices without ACP internals", async (t) => {
  const { start, wait, call } = await setup(t);
  const job = await start("permission");
  const { permission } = await wait(job);
  assert.deepEqual(permission.toolCall, {
    toolCallId: "permission", kind: "edit", rawInput: { path: "file" },
    locations: [{ path: "/file" }], content: [{ type: "diff", path: "/file", newText: "new" }],
  });
  assert.deepEqual(permission.options[0], { optionId: "ok", kind: "allow_once", name: "Yes" });
  assert.equal(permission.sessionId, undefined);
  assert.equal(permission._meta, undefined);
  assert.deepEqual((await call("status", { taskId: job.taskId })).permission, permission);
});

test("one-shot permissions bind to task and project, and use isolated strict profiles", async (t) => {
  const { start, wait, call, cancel, calls, roots, dir } = await setup(t);
  const parent = path.join(dir, ".gemini", "antigravity-cli");
  fs.mkdirSync(parent, { recursive: true });
  const config = path.join(parent, "settings.json");
  const original = JSON.stringify({ toolPermission: "always-proceed", agentMode: "auto" });
  fs.writeFileSync(config, original);
  const a = await start("permission", { agentMode: "default", toolPermission: "strict" });
  const b = await start("permission", { agentMode: "default", toolPermission: "strict" });
  const [one, two] = await Promise.all([wait(a), wait(b)]);
  assert.equal(one.agentMode, "default");
  assert.equal(two.toolPermission, "strict");
  const profiles = calls().filter((c) => c.pid);
  assert.equal(new Set(profiles.map((p) => p.profile)).size, 2);
  assert.ok(profiles.every((p) => p.toolPermission === "strict" && p.agentMode === ""));
  assert.equal(fs.readFileSync(config, "utf8"), original);
  assert.equal((await call("list", { state: "awaiting_permission" })).length, 2);
  assert.deepEqual((await call("status", { taskId: a.taskId })).permission, one.permission);
  const args = { taskId: a.taskId, permissionId: one.permission.permissionId, decision: "allow_once" };
  await assert.rejects(call("permission", { ...args, taskId: b.taskId }), /PERMISSION_UNAVAILABLE/);
  await assert.rejects(call("permission", { ...args, decision: "allow_always" }));
  await call("permission", args);
  await assert.rejects(call("permission", args), /PERMISSION_UNAVAILABLE/);
  const result = await wait(a);
  assert.equal(result.result, "ok");
  assert.equal(result.approved, 1);
  const other = { ...args, taskId: b.taskId, permissionId: two.permission.permissionId };
  const saved = roots.pop();
  await assert.rejects(call("permission", other), /OUTSIDE_PROJECT/);
  await cancel(b);
  roots.push(saved);
  await assert.rejects(call("permission", other), /PERMISSION_UNAVAILABLE/);
  assert.equal((await wait(b)).state, "cancelled");
  await until(() => profiles.some((p) => !fs.existsSync(p.profile)));
  const persistent = await start("persistent");
  const { permission } = await wait(persistent);
  assert.deepEqual(permission.choices, ["allow_always", "reject_once"]);
  assert.equal(permission.expiresAt, undefined);
  const decision = { taskId: persistent.taskId, permissionId: permission.permissionId };
  await assert.rejects(call("permission", { ...decision, decision: "allow_once" }), /PERMISSION_OPTION_UNAVAILABLE/);
  await call("permission", { ...decision, decision: "allow_always", optionId: "ok" });
  assert.equal((await wait(persistent)).result, "ok");
});

test("concurrent ACP permission calls require independent one-shot decisions", async (t) => {
  const { start, wait, call } = await setup(t);
  const job = await start("pair");
  const first = await wait(job);
  assert.equal(first.permission.toolCall.toolCallId, "first");
  const args = { taskId: job.taskId, permissionId: first.permission.permissionId, decision: "allow_once" };
  await call("permission", args);
  const second = await wait(job);
  assert.equal(second.permission.toolCall.toolCallId, "second");
  await assert.rejects(call("permission", args), /PERMISSION_UNAVAILABLE/);
  await call("permission", { ...args, permissionId: second.permission.permissionId, decision: "reject_once" });
  const final = await wait(job);
  assert.equal(final.result, "ok,no");
  assert.equal(final.approved, 1);
  assert.equal(final.denied, 1);
  assert.equal(final.permission, undefined);
});

test("plain text tasks support follow-ups and queued cancellation without Git", async (t) => {
  const { start, call, wait, cancel, calls } = await setup(t);
  const a = await start("wait");
  const b = await start("wait");
  await until(() => calls().filter((c) => c.text === "wait").length === 2);
  const skipped = await call("reply", { sessionId: a.sessionId, prompt: "skip" });
  const job = await start("Check this code");
  assert.equal((await wait(skipped, 0)).state, "queued");
  assert.equal((await wait(job)).result, "Check this code 1");
  await cancel(skipped);
  assert.equal((await wait(skipped)).state, "cancelled");
  await cancel(a);
  assert.equal((await wait(job)).result, "Check this code 1");
  const next = await call("reply", { sessionId: job.sessionId, prompt: "Explain the finding" });
  assert.equal(next.sessionId, job.sessionId);
  assert.equal((await wait(next)).result, "Explain the finding 2");
  assert.ok(!calls().some((c) => c.text === "skip"));
  await cancel(b);
});

test("native mode and permission presets are session-local and persist on replies", async (t) => {
  const { start, wait, call, calls, write } = await setup(t);
  const check = await call("check");
  assert.equal(check.acpDefaults, undefined);
  for (const agentMode of ["default", "plan", "accept-edits", "auto"]) {
    for (const toolPermission of ["strict", "request-review", "proceed-in-sandbox", "always-proceed"]) {
      const options = { agentMode, toolPermission };
      const requestId = agentMode + "-" + toolPermission;
      const job = await start("exact prompt", { ...options, requestId });
      assert.deepEqual(await start("exact prompt", { ...options, requestId }), job);
      const result = await wait(job);
      assert.equal(result.state, "succeeded", result.error);
      const profile = calls().filter((c) => c.pid).at(-1);
      assert.equal(profile.agentMode, agentMode === "default" ? "" : agentMode);
      assert.equal(profile.toolPermission, toolPermission);
      assert.equal(profile.sandbox, false);
      const log = calls().filter((c) => c.sessionId === "session-" + profile.pid);
      assert.equal(log.at(-1).prompt, "exact prompt");
      assert.deepEqual(log.filter((c) => c.modeId).map((c) => c.modeId), agentMode === "default" ? [] : [agentMode]);
      const reply = await call("reply", { sessionId: job.sessionId, prompt: "follow up" });
      const final = await wait(reply);
      assert.equal(final.result, "follow up 2");
      for (const item of [job, result, reply, final]) {
        assert.equal(item.agentMode, agentMode);
        assert.equal(item.toolPermission, toolPermission);
      }
    }
  }
  await assert.rejects(start("exact prompt", { requestId: "auto-always-proceed" }), /REQUEST_CONFLICT/);
  write("no-auto", "");
  const unsupported = await start("not sent", { agentMode: "auto" });
  assert.equal((await wait(unsupported)).error, "MODE_UNAVAILABLE");
  assert.ok(!calls().some((c) => c.prompt === "not sent"));
});

test("agent mode and tool permission default independently and persist on replies", async (t) => {
  const { start, wait, call, calls, dir } = await setup(t);
  const parent = path.join(dir, ".gemini", "antigravity-cli");
  fs.mkdirSync(parent, { recursive: true });
  fs.writeFileSync(path.join(parent, "settings.json"), JSON.stringify({ agentMode: "accept-edits", toolPermission: "always-proceed" }));
  for (const [input, agentMode, toolPermission] of [
    [{}, "accept-edits", "always-proceed"],
    [{ agentMode: "plan" }, "plan", "always-proceed"],
    [{ toolPermission: "strict" }, "accept-edits", "strict"],
  ]) {
    const job = await start("first", input);
    const result = await wait(job);
    assert.equal(result.state, "succeeded");
    const profile = calls().filter((entry) => entry.pid).at(-1);
    const next = await call("reply", { sessionId: job.sessionId, prompt: "again" });
    const final = await wait(next);
    assert.equal(final.result, "again 2");
    assert.equal(calls().find((e) => e.sessionId === "session-" + profile.pid && e.modeId)?.modeId, agentMode);
    for (const item of [result, profile, final]) {
      assert.equal(item.agentMode, agentMode);
      assert.equal(item.toolPermission, toolPermission);
    }
  }
});

test("model discovery is isolated and reports model-specific efforts without a prompt", async (t) => {
  const { cwd, call, calls, start, wait } = await setup(t);
  const job = await start("first", { model: "other", effort: "max" });
  assert.equal((await wait(job)).effort, "max");
  const catalog = await call("models", { cwd });
  assert.deepEqual(catalog, {
    defaultModel: "m", defaultEffort: "high",
    models: [
      { id: "m", name: "m", efforts: ["low", "high"] },
      { id: "other", name: "other", efforts: ["medium", "max"] },
      { id: "fixed", name: "fixed", efforts: [] },
    ],
  });
  assert.equal(calls().filter((c) => c.prompt).length, 1);
  const next = await call("reply", { sessionId: job.sessionId, prompt: "again" });
  const final = await wait(next);
  assert.equal(final.result, "again 2");
  assert.equal(final.model, "other");
  assert.equal(final.effort, "max");
  assert.deepEqual(calls().filter((c) => c.configId).map((c) => c.value), ["other", "max", "other", "fixed"]);
});

test("effort follows model selection, defaults and unsupported values fail before prompting", async (t) => {
  const { start, wait, calls, write } = await setup(t);
  const first = await wait(await start("default"));
  assert.equal(first.model, "m");
  assert.equal(first.effort, "high");
  const low = await wait(await start("low", { effort: "low" }));
  assert.equal(low.effort, "low");
  const other = await wait(await start("other", { model: "other" }));
  assert.equal(other.effort, "medium");
  const fixed = await wait(await start("fixed", { model: "fixed" }));
  assert.equal(fixed.state, "succeeded");
  assert.equal(fixed.effort, undefined);
  for (const options of [{ effort: "max" }, { model: "fixed", effort: "low" }, { model: "other", effort: "high" }])
    assert.equal((await wait(await start("skip", options))).error, "EFFORT_UNAVAILABLE");
  assert.equal((await wait(await start("skip", { model: "missing" }))).error, "MODEL_UNAVAILABLE");
  write("ignore-effort", "");
  assert.equal((await wait(await start("skip", { effort: "low" }))).error, "EFFORT_UNAVAILABLE");
  assert.ok(!calls().some((c) => c.prompt === "skip"));
});

test("aborting an MCP decision during root verification leaves permission pending", async (t) => {
  const { start, wait, call, client, cwd } = await setup(t);
  const job = await start("permission");
  const { permission } = await wait(job);
  const args = { taskId: job.taskId, permissionId: permission.permissionId, decision: "allow_once" };
  const controller = new AbortController();
  client.setRequestHandler(ListRootsRequestSchema, async () => {
    if (!controller.signal.aborted) {
      controller.abort();
      await delay(100);
    }
    return { roots: [{ uri: pathToFileURL(cwd).href }] };
  });
  await assert.rejects(client.callTool(
    { name: "agy_permission", arguments: args }, undefined, { signal: controller.signal },
  ));
  await delay(250);
  const pending = await wait(job, 0);
  assert.equal(pending.approved, 0);
  assert.equal(pending.permission.permissionId, args.permissionId);
  await call("permission", { ...args, decision: "reject_once" });
  assert.equal((await wait(job)).result, "no");
});

test("withdrawn ACP permission is cancelled without removing the next request", async (t) => {
  const { start, wait, write, call } = await setup(t);
  write("withdraw-first", "");
  const job = await start("pair");
  let pending = await wait(job);
  await until(async () => {
    pending = await wait(job, 0);
    return pending.permission?.toolCall.toolCallId === "second";
  });
  await call("permission", {
    taskId: job.taskId, permissionId: pending.permission.permissionId, decision: "allow_once",
  });
  const final = await wait(job);
  assert.equal(final.result, "cancelled,ok");
  assert.equal(final.approved, 1);
});

test("one failed model probe leaves other efforts available", async (t) => {
  const { cwd, call, write } = await setup(t);
  write("reject-model", "");
  const result = await call("models", { cwd });
  assert.deepEqual(result.models.map((m) => m.efforts), [["low", "high"], null, []]);
  assert.equal(result.models[1].error, "MODEL_UNAVAILABLE");
});

test("settings read failure is diagnosable before the first prompt", async (t) => {
  const { dir, call, start, wait, calls } = await setup(t);
  const parent = path.join(dir, ".gemini", "antigravity-cli");
  fs.mkdirSync(parent, { recursive: true });
  fs.writeFileSync(path.join(parent, "settings.json"), "{");
  const info = await call("check");
  assert.equal(info.acp, false);
  assert.equal(info.acpError, "SETTINGS_UNREADABLE");
  assert.equal((await wait(await start("skip"))).error, info.acpError);
  assert.ok(!calls().some((c) => c.prompt));
});

test("unwritable profile is reported separately from authentication", {
  skip: process.platform !== "linux",
}, async (t) => {
  const { dir, call, start, wait } = await setup(t);
  fs.mkdirSync(path.join(dir, ".gemini"));
  fs.symlinkSync("/sys", path.join(dir, ".gemini", "antigravity-cli"));
  const info = await call("check");
  assert.equal(info.authentication, "signed-in");
  assert.equal(info.acp, false);
  assert.equal(info.acpError, "PROFILE_UNWRITABLE");
  assert.equal((await wait(await start("skip"))).error, info.acpError);
});

test("the live model check adapts to restricted catalogs", () => {
  const catalog = { defaultModel: "base", defaultEffort: "high", models: [
    { id: "fixed", efforts: [] }, { id: "unknown", efforts: null },
  ] };
  assert.equal(chooseModel(catalog), undefined);
  catalog.models.push({ id: "base", efforts: ["high", "medium"] });
  assert.deepEqual(chooseModel(catalog), { model: "base", effort: "medium" });
  catalog.models.push({ id: "alt", efforts: ["max"] });
  assert.deepEqual(chooseModel(catalog), { model: "alt", effort: "max" });
});

async function watchEvent({ watch }) {
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath, [watch.script, watch.directory], { timeout: 6000 },
  );
  assert.equal(stderr, "");
  assert.equal(stdout.trim(), "AGY_READY");
}

test("background watcher handles late subscriptions, permission queue, reply and failure", async (t) => {
  const { start, call, wait } = await setup(t);
  const job = await start("pair");
  await wait(job);
  for (const toolCallId of ["first", "second"]) {
    await watchEvent(job);
    const pending = await wait(job, 0);
    assert.equal(pending.permission.toolCall.toolCallId, toolCallId);
    await call("permission", {
      taskId: job.taskId, permissionId: pending.permission.permissionId, decision: "reject_once",
    });
  }
  await watchEvent(job);
  assert.equal((await wait(job, 0)).result, "no,no");
  const reply = await call("reply", { sessionId: job.sessionId, prompt: "crash" });
  assert.notEqual(reply.watch.directory, job.watch.directory);
  await watchEvent(reply);
  assert.equal((await wait(reply, 0)).state, "failed");
});

test("a decision clears the signal while work continues", async (t) => {
  const { start, call, wait, cancel } = await setup(t);
  const job = await start("permission-wait");
  await watchEvent(job);
  const pending = await wait(job, 0);
  assert.equal(pending.state, "awaiting_permission");
  await call("permission", {
    taskId: job.taskId, permissionId: pending.permission.permissionId, decision: "allow_once",
  });
  assert.deepEqual(fs.readdirSync(job.watch.directory), []);
  assert.equal((await wait(job, 0)).state, "running");
  await cancel(job);
  await watchEvent(job);
  assert.equal((await wait(job, 0)).state, "cancelled");
});

test("background watchers isolate concurrent jobs and release on cancellation or disconnect", async (t) => {
  const { start, wait, cancel, close, calls } = await setup(t);
  const a = await start("wait");
  const b = await start("wait");
  await until(() => calls().filter((c) => c.text === "wait").length === 2);
  const event = watchEvent(a);
  const disconnected = assert.rejects(watchEvent(b), /WATCH_UNAVAILABLE/);
  await delay(300);
  await cancel(a);
  await event;
  assert.equal((await wait(a, 0)).state, "cancelled");
  assert.deepEqual(fs.readdirSync(b.watch.directory), []);
  await close();
  await disconnected;
  for (const job of [a, b]) assert.ok(!fs.existsSync(job.watch.directory));
});

test("combined watcher wakes for a new permission while the first job keeps running", async (t) => {
  const { start, calls, wait, cancel, call } = await setup(t);
  const a = await start("wait");
  const blocker = await start("permission");
  const first = await wait(blocker);
  const b = await call("reply", { sessionId: blocker.sessionId, prompt: "permission" });
  const watchBoth = () => promisify(execFile)(process.execPath,
    [a.watch.script, a.watch.directory, b.watch.directory], { timeout: 6000 });
  const event = watchBoth();
  await delay(300);
  assert.equal((await wait(b, 0)).state, "queued");
  await call("permission", { taskId: blocker.taskId, permissionId: first.permission.permissionId, decision: "allow_once" });
  assert.equal((await event).stdout.trim(), "AGY_READY 2");
  assert.equal((await wait(a, 0)).state, "running");
  const pending = await wait(b, 0);
  assert.equal(pending.state, "awaiting_permission");
  await call("permission", {
    taskId: b.taskId, permissionId: pending.permission.permissionId, decision: "reject_once",
  });
  assert.equal((await watchBoth()).stdout.trim(), "AGY_READY 2");
  assert.equal((await wait(b, 0)).state, "succeeded");
  await cancel(a);
  await wait(a);
  assert.equal((await watchBoth()).stdout.trim(), "AGY_READY 1 2");
});

test("a watcher detects a killed MCP server and releases its empty signal directory", async (t) => {
  const { start, calls, transport } = await setup(t);
  const job = await start("wait");
  const directory = job.watch.directory;
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  await until(() => calls().some((c) => c.text === "wait"));

  const exit = assert.rejects(promisify(execFile)(process.execPath,
    [job.watch.script, directory], { timeout: 26000 }), { code: 1, stderr: "WATCH_UNAVAILABLE\n" });
  await delay(500);
  process.kill(transport.pid, "SIGKILL");
  await exit;
  assert.ok(!fs.existsSync(directory));
});

test("large requests, results and caller-specified waits preserve data", async (t) => {
  const { start, wait, call } = await setup(t);
  const prompt = "a".repeat(1100000);
  const job = await start(prompt, { requestId: "b".repeat(256) });
  const result = await wait(job, 2 ** 32);
  assert.equal(result.state, "succeeded", result.error);
  assert.equal(result.result.length, prompt.length + 2);
  assert.ok(result.result === prompt + " 1");
  assert.equal((await call("wait", { taskId: job.taskId })).result.length, result.result.length);
});

test("native permission payloads and queues are not capped", async (t) => {
  const { start, call, wait } = await setup(t);
  const { taskId } = await start("many-permissions");
  for (let i = 0; i < 18; i++) {
    const { permission } = await call("wait", { taskId });
    assert.equal(permission.toolCall.toolCallId, String(i));
    assert.equal(permission.toolCall.rawInput.text.length, 40000);
    await call("permission", { taskId, permissionId: permission.permissionId, decision: "reject_once" });
  }
  assert.equal((await wait({ taskId })).result, Array(18).fill("no").join(","));
});

test("same-session follow-ups run in order without a queue cap", async (t) => {
  const { start, call, wait } = await setup(t);
  const first = await start("permission");
  const { permission } = await wait(first);
  const jobs = [];
  for (let i = 0; i < 20; i++) {
    jobs.push(await call("reply", { sessionId: first.sessionId, prompt: "next-" + i }));
  }
  await call("permission", { taskId: first.taskId, permissionId: permission.permissionId, decision: "cancel" });
  for (const [i, job] of jobs.entries()) assert.equal((await wait(job)).result, "next-" + i + " " + (i + 2));
});
