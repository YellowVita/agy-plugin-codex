import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "./client.mjs";
import { ROOT, makeTempDir } from "./helpers.mjs";

async function setup(t, { noRoots = false } = {}) {
  const dir = makeTempDir("agy mcp ");
  const cwd = path.join(dir, "project");
  const plugin = path.join(dir, "cached plugin");
  fs.cpSync(path.join(ROOT, "plugins/agy"), plugin, { recursive: true });
  fs.mkdirSync(cwd);
  const record = path.join(dir, "calls");
  fs.writeFileSync(record, "");
  const calls = () => fs.readFileSync(record, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const env = { RECORD: record, AGY_BIN: path.join(ROOT, "tests/fake-acp.mjs") };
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
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org", ...args], { cwd });
  const write = (name, data) => fs.writeFileSync(path.join(cwd, name), data);
  return { ...conn, cwd, dir, roots, open, git, write, start, wait, cancel, calls };
}
async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return;
    await delay(25);
  }
  assert.fail("condition timed out");
}

test("cached server exposes eight tools, diagnoses without roots and refuses unscoped tasks", async (t) => {
  const { client, call, start, calls } = await setup(t, { noRoots: true });
  const tools = (await client.listTools()).tools;
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ["cancel", "check", "list", "reply", "review", "start", "status", "wait"].map((s) => "agy_" + s),
  );
  const result = await call("check");
  assert.equal(result.acp, true);
  assert.equal(result.authentication, "signed-in");
  assert.equal(result.modelCount, 1);
  await assert.rejects(start("nope"), /NO_ROOTS/);
  assert.ok(!calls().some((c) => c.text));
});

test("rejects escaped roots, broader git roots and unverified strict tasks before prompting", async (t) => {
  const { start, call, cwd, dir, git, roots, calls } = await setup(t);
  git("init", "-q");
  fs.symlinkSync(dir, path.join(cwd, "outside"));
  await assert.rejects(start("no", { cwd: path.join(cwd, "outside") }), /OUTSIDE_PROJECT/);
  await assert.rejects(start("no", { mode: "strict-read" }), /PROTECTION_UNAVAILABLE/);
  await assert.rejects(call("review", { cwd, mode: "strict-read" }), /PROTECTION_UNAVAILABLE/);
  roots[0] = path.join(cwd, "sub");
  fs.mkdirSync(roots[0]);
  await assert.rejects(call("review", { cwd: roots[0] }), /OUTSIDE_PROJECT/);
  assert.deepEqual(calls(), []);
});

test("two sessions, cancellation race, wait timeout, reply and request deduplication", async (t) => {
  const { start, call, calls, wait, cancel } = await setup(t);
  const [a, b] = await Promise.all([start("wait", { requestId: "x" }), start("wait", { requestId: "x" })]);
  assert.deepEqual(a, b);
  await assert.rejects(start("different", { requestId: "x" }), /REQUEST_CONFLICT/);
  await assert.rejects(call("reply", { sessionId: a.sessionId, prompt: "more" }), /SESSION_BUSY/);
  await until(() => calls().some((c) => c.text === "wait"));
  assert.equal((await wait(a, 10)).state, "running");
  const other = await start("other", { model: "m" });
  assert.equal((await wait(other)).result, "other 1");
  await cancel(a);
  assert.equal((await wait(a)).state, "cancelled");
  assert.equal((await cancel(a)).state, "cancelled");
  const input = { sessionId: other.sessionId, prompt: "permission", requestId: "next" };
  const later = await call("reply", input);
  const reply = await wait(later);
  assert.equal(reply.denied, 1);
  assert.equal(reply.result, "no");
  assert.equal(calls().filter((c) => c.text === "wait").length, 1);
  for (const s of ["third", "fourth"]) await wait(await start(s));
  assert.deepEqual(await call("reply", input), later);
  await assert.rejects(call("reply", { ...input, requestId: "late" }), /SESSION_UNAVAILABLE/);
  assert.equal((await call("list", { state: "cancelled" })).length, 1);
});

test("snapshot remains fixed across queue delays, previews and bad schema never succeed as reviews", async (t) => {
  const { cwd, call, git, write, calls, wait, cancel, start } = await setup(t);
  git("init", "-qb", "main");
  write("a", "base");
  git("add", ".");
  git("commit", "-qm", "initial");
  write("a", "before");
  write(".env", "hidden");
  const preview = await call("review", { cwd, dryRun: true });
  assert.deepEqual(preview.files, ["a"]);
  assert.deepEqual(preview.omitted, [".env"]);
  assert.deepEqual(calls(), []);
  const a = await start("wait"),
    b = await start("wait");
  await until(() => calls().filter((c) => c.text === "wait").length === 2);
  const review = await call("review", { cwd });
  assert.equal((await wait(review, 0)).state, "queued");
  const queued = await start("should not run");
  await cancel(queued);
  write("a", "after");
  await cancel(a);
  assert.equal((await wait(review)).error, "SNAPSHOT_CHANGED");
  assert.ok(!calls().some((c) => c.diff || c.text === "should not run"));
  await cancel(b);
  const ok = await wait(await call("review", { cwd }));
  assert.equal(ok.result.review.outcome, "no-issues");
  const sent = calls().find((c) => c.diff);
  assert.match(sent.diff, /after/);
  assert.doesNotMatch(sent.diff, /hidden/);
  assert.equal(fs.existsSync(sent.dir), false);
  assert.equal((await wait(await call("review", { cwd, focus: "bad" }))).error, "INVALID_REVIEW_RESULT");
  const slow = await call("review", { cwd, focus: "slow" });
  await until(() => calls().filter((c) => c.diff).length === 3);
  await cancel(slow);
  assert.equal((await wait(slow)).state, "cancelled");
  assert.equal(fs.existsSync(calls().at(-1).dir), false);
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

test("missing unrelated roots, detached pipes and staged review failures do not hide changes", async (t) => {
  const { roots, git, write, cwd, call, wait } = await setup(t);
  roots.push(path.join(cwd, "missing"));
  git("init", "-q");
  write("a", "first");
  git("add", ".");
  const review = (focus) => call("review", { cwd, staged: true, focus });
  const failed = await wait(await review("mutate"));
  assert.equal(failed.state, "failed");
  assert.equal(failed.changedDuringReview, true);
  const pipes = await wait(await review("pipes"), 3000);
  assert.equal(pipes.state, "succeeded");
});

test("HEAD, index, and untracked changes invalidate queued snapshots", async (t) => {
  const { cwd, git, write, start, call, cancel, wait, calls } = await setup(t);
  git("init", "-qb", "main");
  write("a", "base");
  git("add", ".");
  git("commit", "-qm", "init");
  const a = await start("wait"),
    b = await start("wait");
  await until(() => calls().filter((c) => c.text === "wait").length === 2);
  write("new", "v1");
  const head = await call("review", { cwd });
  git("commit", "--allow-empty", "-qm", "next");
  const untracked = await call("review", { cwd });
  write("new", "v2");
  write("a", "staged");
  git("add", "a");
  const index = await call("review", { cwd, staged: true });
  write("a", "updated");
  git("add", "a");
  await cancel(a);
  for (const job of [head, untracked, index]) assert.equal((await wait(job)).error, "SNAPSHOT_CHANGED");
  assert.ok(!calls().some((c) => c.diff));
  await cancel(b);
});

test("write is explicit, concurrent replies fail and revoked roots hide results", async (t) => {
  const { roots, start, calls, call, wait } = await setup(t);
  const job = await start("edit", { mode: "write" });
  assert.equal((await wait(job)).state, "succeeded");
  assert.ok(calls().some((c) => c.modeId === "accept-edits"));
  const follow = await call("reply", { sessionId: job.sessionId, prompt: "wait" });
  await assert.rejects(call("reply", { sessionId: job.sessionId, prompt: "again" }), /SESSION_BUSY/);
  roots.length = 0;
  await assert.rejects(wait(follow, 0), /OUTSIDE_PROJECT/);
  assert.deepEqual(await call("list"), []);
});

test("automatic project roots default to the launch directory and stay within configured limits", async (t) => {
  const { cwd, dir } = await setup(t);
  const sub = path.join(cwd, "sub");
  fs.mkdirSync(sub);
  const fake = { AGY_BIN: path.join(ROOT, "tests/fake-acp.mjs"), RECORD: path.join(dir, "record") };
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
  for (const cwd of [path.parse(ROOT).root, process.env.HOME]) {
    const c = await connect(cwd);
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
  const env = { AGY_BIN: path.join(ROOT, "tests/fake-acp.mjs"), RECORD: path.join(dir, "record") };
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

test("ACP parent exit frees a slot even if a descendant inherited stdout", async (t) => {
  const { start, wait, cancel } = await setup(t);
  const stuck = await start("wait");
  const crash = await start("orphan-pipe");
  const next = await start("next");
  assert.equal((await wait(crash, 2800)).state, "failed");
  assert.equal((await wait(next, 1500)).result, "next 1");
  await cancel(stuck);
});

test("a project-local TMPDIR cannot add the snapshot to the working diff", async (t) => {
  const { cwd, dir, git, write, calls } = await setup(t);
  git("init", "-q");
  write("a", "test");
  const tmp = path.join(cwd, "tmp");
  fs.mkdirSync(tmp);
  const { call, close } = await connect(cwd, {
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    AGY_BIN: path.join(ROOT, "tests/fake-acp.mjs"),
    RECORD: path.join(dir, "calls"),
  });
  t.after(close);
  const { taskId } = await call("review");
  const result = await call("wait", { taskId });
  assert.equal(result.state, "succeeded", result.error);
  const sent = calls().find((c) => c.diff);
  assert.doesNotMatch(sent.diff, /review\.diff/);
  assert.equal(sent.dir.startsWith(cwd + path.sep), false);
  assert.equal(fs.existsSync(sent.dir), false);
});
