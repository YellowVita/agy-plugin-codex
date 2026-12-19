import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { ROOT, makeTempDir } from "./helpers.mjs";

function fixture(t, initial = true) {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd });
  const write = (name, text) => fs.writeFileSync(path.join(cwd, name), text);
  git("init", "-q", "-b", "main");
  if (initial) {
    write("app.js", "initial\n");
    git("add", ".");
    git("commit", "-qm", "initial");
  }
  const fake = path.join(dir, "fake.mjs");
  const record = path.join(dir, "record.json");
  fs.writeFileSync(fake, `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const argv = process.argv.slice(2);
const dir = argv[argv.indexOf("--add-dir")+1];
const diff = fs.readFileSync(path.join(dir,"review.diff"), "utf8");
fs.writeFileSync(process.env.RECORD, JSON.stringify({argv, dir, diff}));
if (process.env.FAIL_REVIEW) { fs.writeFileSync("unexpected",""); process.exit(3); }
console.log(JSON.stringify({status:"SUCCESS", structured_output:process.env.REVIEW_OUTPUT ? JSON.parse(process.env.REVIEW_OUTPUT) : {outcome:"no-issues",overview:"ok",issues:[],unchecked:[]}}));
`, { mode: 0o700 });
  const env = {};
  function run(...args) {
    const result = spawnSync(process.execPath, [path.join(ROOT, "plugins/agy/scripts/agy-task.mjs"), "--review", ...args],
      { cwd, encoding: "utf8", env: { ...process.env, ...env, AGY_BIN: fake, RECORD: record, FAIL_REVIEW: args.includes("fail") ? "1" : "" } });
    const data = fs.existsSync(record) && JSON.parse(fs.readFileSync(record));
    if (data) {
      assert.equal(fs.existsSync(data.dir), false);
      fs.unlinkSync(record);
    }
    return { ...result, data };
  }
  return { git, write, run, cwd, env };
}

test("includes local changes and safe new text, skips secrets, binary and symlinks", t => {
  const {git, write, run, cwd} = fixture(t);
  write(".env.local", "SECRET");
  git("add", ".env.local");
  write("app.js", "edited");
  write("new [1].js", "new content");
  write("image", Buffer.from([0,1]));
  fs.symlinkSync(".env.local", path.join(cwd,"link"));
  const {status, stderr, data} = run("--", "edge cases");
  assert.equal(status, 0, stderr);
  assert.match(data.diff, /edited/);
  assert.match(data.diff, /new content/);
  assert.doesNotMatch(data.diff, /SECRET/);
  assert.match(stderr, /unchecked.*image.*link/);
  assert.ok(data.argv.includes("--sandbox"));
  assert.ok(data.argv.some(a => a.endsWith("review-result.schema.json")));
  assert.match(data.argv.at(-1), /Read-only task:.*edge cases/s);
});

test("staged and branch snapshots exclude later working edits", t => {
  const {git, write, run} = fixture(t);
  git("switch", "-qc", "feature");
  write("app.js", "committed");
  git("commit", "-qam", "feature");
  assert.match(run().data.diff, /committed/);
  write("app.js", "index");
  git("add", ".");
  write("app.js", "local");
  const staged = run("--staged").data.diff;
  assert.match(staged, /\+index/);
  assert.doesNotMatch(staged, /local/);
  assert.match(run("--base", "main").data.diff, /\+committed/);
});

test("preview, empty scope and invalid options never invoke agy", t => {
  const {write, run} = fixture(t);
  assert.match(run().stdout, /No changes/);
  write("new", "private contents");
  const preview = run("--dry-run");
  assert.equal(preview.data, false);
  assert.match(preview.stdout, /"new"/);
  assert.doesNotMatch(preview.stdout, /private contents/);
  for (const args of [["--staged","--base","main"],["--mode","write"],["--no-sandbox"],["--base","--help"]]) {
    const result = run(...args);
    assert.equal(result.data, false);
    assert.notEqual(result.status, 0);
  }
});

test("initial commit review includes staged and untracked files", t => {
  const {write, git, run} = fixture(t, false);
  write("first", "one");
  git("add", ".");
  write("second", "two");
  assert.match(run().data.diff, /one.*two|two.*one/s);
  assert.doesNotMatch(run("--staged").data.diff, /two/);
});

test("cleans up on failure and reports status changes", t => {
  const {write, run} = fixture(t);
  write("app.js", "edit");
  const result = run("--", "fail");
  assert.equal(result.status, 3);
  assert.match(result.stderr, /Git status changed/);
});

test("a file replaced by a directory cannot reinclude excluded descendants", t => {
  const {git, write, run, cwd} = fixture(t);
  fs.unlinkSync(path.join(cwd, "app.js"));
  fs.mkdirSync(path.join(cwd, "app.js"));
  write("app.js/.env", "DUMMY_SECRET");
  write("app.js/public[1]", "allowed");
  git("add", "-A");
  for (const args of [[], ["--staged"], ["--base", "HEAD~1"]]) {
    if (args.includes("--base")) git("commit", "-qm", "replace file");
    const preview = run(...args, "--dry-run");
    assert.deepEqual(JSON.parse(preview.stdout.trim().split("\n").at(-1)), ["app.js", "app.js/public[1]"]);
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /unchecked.*\.env/);
    assert.doesNotMatch(result.data.diff, /DUMMY_SECRET|\.env/);
    assert.match(result.data.diff, /-initial/);
    assert.match(result.data.diff, /\+allowed/);
  }
});

test("unborn working tree never follows a symlinked parent of an index path", t => {
  const {git, write, run, cwd} = fixture(t, false);
  fs.mkdirSync(path.join(cwd, "lib"));
  write("lib/app.js", "original");
  git("add", ".");
  fs.renameSync(path.join(cwd, "lib"), path.join(cwd, "../outside"));
  fs.symlinkSync("../outside", path.join(cwd, "lib"));
  write("../outside/app.js", "OUTSIDE_TEST");
  write("safe", "ok");
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /unchecked.*lib\/app.js/);
  assert.doesNotMatch(result.data.diff, /OUTSIDE_TEST/);
  assert.match(result.data.diff, /ok/);
  assert.match(run("--staged").data.diff, /original/);
});

test("missing option values and misplaced dry-run never start agy", t => {
  const {write, run} = fixture(t);
  write("a", "text");
  for (const arg of ["--model", "--timeout", "--effort", "--base", "--cwd", "focus"]) {
    const result = run(arg, "--dry-run");
    assert.equal(result.data, false, arg);
    assert.equal(result.status, 2, arg);
  }
});

test("rejects malformed or inconsistent review results and accepts a valid finding", t => {
  const {write, run, env} = fixture(t);
  write("a", "text");
  const issue = {severity:"major", path:"a", line:1, problem:"bug", evidence:"case", fix:"solution"};
  const valid = {outcome:"issues-found", overview:"Check a", issues:[issue], unchecked:[]};
  for (const result of [{}, {...valid, unchecked:[1]}, {...valid, issues:[]},
      {...valid, issues:[{...issue, line:0}]}, {...valid, issues:[{...issue, fix:undefined}]},
      {...valid, issues:[{...issue, severity:"other"}]}, {...valid, extra:true}]) {
    env.REVIEW_OUTPUT = JSON.stringify(result);
    const response = run();
    assert.equal(response.status, 3, env.REVIEW_OUTPUT);
    assert.match(response.stdout, /status=ERROR/);
    assert.match(response.stdout, /invalid review result/);
  }
  env.REVIEW_OUTPUT = JSON.stringify(valid);
  assert.equal(run().status, 0);
});

test("submodule configuration cannot inline nested changes into the review", t => {
  const nested = fixture(t);
  nested.write(".env", "ORIGINAL_SECRET");
  nested.git("add", "-f", ".env");
  nested.git("commit", "-qm", "nested");
  const {git, write, run} = fixture(t);
  git("-c", "protocol.file.allow=always", "submodule", "add", "-q", nested.cwd, "vendor");
  git("commit", "-qm", "vendor");
  git("config", "diff.submodule", "diff");
  write("vendor/.env", "NESTED_SECRET");
  write("app.js", "public change");
  const preview = run("--dry-run");
  assert.match(preview.stderr, /unchecked.*vendor/);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.data.diff, /public change/);
  assert.doesNotMatch(result.data.diff, /SECRET|vendor\/.env/);
});

test("replacing a sensitive file with a directory keeps preview and patch consistent", t => {
  const {git, write, run, cwd} = fixture(t);
  write(".env", "OLD_SECRET");
  git("add", "-f", ".env");
  git("commit", "-qm", "file");
  fs.unlinkSync(path.join(cwd, ".env"));
  fs.mkdirSync(path.join(cwd, ".env"));
  write(".env/foo.js", "public change");
  git("add", "-f", ".env");
  const preview = run("--staged", "--dry-run");
  assert.match(preview.stdout, /\.env\/foo.js/);
  const result = run("--staged");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.data.diff, /public change/);
  assert.doesNotMatch(result.data.diff, /OLD_SECRET/);
});
