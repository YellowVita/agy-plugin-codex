#!/usr/bin/env node
import fs from "node:fs";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import path from "node:path";
const args = process.argv.slice(2);
const log = (msg) => process.env.RECORD && fs.appendFileSync(process.env.RECORD, JSON.stringify(msg) + "\n");
const send = (obj) => console.log(JSON.stringify({ jsonrpc: "2.0", ...obj }));
const reply = (id, result) => send({ id, result });
const sessionId = "session-" + process.pid;
let turn = 0,
  pending,
  ignore = false;
function inheritPipes() {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},5000)"], {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
  });
  child.unref();
}

if (args[0] === "--version") {
  if (fs.existsSync("diagnostic-orphan")) inheritPipes();
  console.log("1.6.1");
}
else if (args[0] === "login") process.exit(0);
else if (args.includes("models"))
  console.log(JSON.stringify({ status: "SUCCESS", command: { data: { models: [{}] } } }));
else if (args[0] === "acp") {
  const profile = path.join(process.env.HOME, ".gemini", "antigravity-cli", args[args.indexOf("--cli_dir_name") + 1]);
  const { toolPermission, agentMode } = JSON.parse(fs.readFileSync(path.join(profile, "settings.json")));
  log({ pid: process.pid, profile, toolPermission, agentMode, sandbox: args.includes("--sandbox") });
  const update = (update) => send({ method: "session/update", params: { sessionId, update } });
  const done = (text) => {
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hidden" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    reply(pending, { stopReason: "end_turn" });
  };
  let model = "m", effort = "high";
  const config = () => {
    const select = (id, currentValue, values) => ({
      id, name: id, type: "select", currentValue, options: values.map((value) => ({ value, name: value })),
    });
    const levels = model === "m" ? ["low", "high"] : ["medium", "max"];
    return [
      select("model", model, ["m", "other", "fixed"]),
      ...(model === "fixed" ? [] : [select("thought_level", effort, levels)]),
    ];
  };
  const answers = [];
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params, result } = JSON.parse(line);
    if (method === "initialize") reply(id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
    if (method === "session/new") {
      if (fs.existsSync("stall-open")) continue;
      reply(id, {
        sessionId,
        configOptions: config(),
        modes: {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Default" },
            { id: "accept-edits", name: "Edit" },
            { id: "plan", name: "Plan" },
            ...(fs.existsSync("no-auto") ? [] : [{ id: "auto", name: "Auto" }]),
          ],
        },
      });
    }
    if (method === "session/set_mode" || method === "session/set_model") {
      log(params);
      reply(id, {});
    }
    if (method === "session/set_config_option") {
      log(params);
      if (params.configId === "model") {
        if (params.value === "other" && fs.existsSync("stall-model")) continue;
        if (params.value === "other" && fs.existsSync("reject-model")) {
          send({ id, error: { code: -32602, message: "unavailable" } });
          continue;
        }
        model = params.value;
        effort = model === "m" ? "high" : "medium";
      } else if (!fs.existsSync("ignore-effort")) effort = params.value;
      reply(id, { configOptions: config() });
    }
    if (method === "session/prompt") {
      const prompt = params.prompt[0].text;
      const text = prompt.split("\n").at(-1);
      log({ text, sessionId, prompt });
      pending = id;
      turn++;
      if (text === "cwd") {
        done(process.cwd());
        continue;
      }
      if (text === "crash") process.exit(1);
      if (text.startsWith("orphan-pipe")) {
        inheritPipes();
        if (text === "orphan-pipe-final") {
          done("final response");
          process.stdout.write("", () => process.exit(0));
        } else process.exit(text === "orphan-pipe" ? 1 : 0);
        continue;
      }
      if (text === "many-permissions") {
        for (let i = 0; i < 18; i++) send({
          method: "session/request_permission", id: "batch-" + i,
          params: {
            sessionId,
            toolCall: { toolCallId: String(i), kind: "read", rawInput: { text: "a".repeat(40000) } },
            options: [
              { optionId: "yes", name: "Allow", kind: "allow_once" },
              { optionId: "no", name: "Reject", kind: "reject_once" },
            ],
          },
        });
      } else if (["permission", "persistent", "pair", "permission-wait"].includes(text)) {
        for (const key of text === "pair" ? ["first", "second"] : [text === "permission-wait" ? text : "permission"]) send({
          method: "session/request_permission",
          id: key,
          params: {
            sessionId,
            _meta: { private: "hidden" },
            toolCall: {
              toolCallId: key, kind: text === "pair" ? "read" : "edit",
              rawInput: { path: "file" }, rawOutput: "hidden", _meta: { private: "hidden" },
              locations: [{ path: "/file", _meta: { private: "hidden" } }],
              content: [{ type: "diff", path: "/file", newText: "new", _meta: { private: "hidden" } }],
            },
            options: [
              { optionId: "ok", name: "Yes", _meta: { private: "hidden" }, kind: text === "persistent" ? "allow_always" : "allow_once" },
              { optionId: "no", name: "No", kind: "reject_once" },
            ],
          },
        });
        if (text === "pair" && fs.existsSync("withdraw-first"))
          send({ method: "$/cancel_request", params: { requestId: "first" } });
      } else if (text === "hang") ignore = true;
      else if (text !== "wait") done(text + " " + turn);
    }
    if (String(id).startsWith("batch-")) {
      answers.push(result.outcome.optionId ?? "cancelled");
      if (answers.length === 18) done(answers.join(","));
    }
    if (id === "first" || id === "second") {
      answers.push(result.outcome.optionId ?? result.outcome.outcome);
      if (answers.length === 2) done(answers.join(","));
    }
    if (id === "permission") done(result.outcome.optionId ?? "cancelled");
    if (method === "session/cancel" && !ignore) done("late success");
  }
} else process.exit(2);
