#!/usr/bin/env node
import fs from "node:fs";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import path from "node:path";
const args = process.argv.slice(2);
const log = (msg) => fs.appendFileSync(process.env.RECORD, JSON.stringify(msg) + "\n");
const send = (obj) => console.log(JSON.stringify({ jsonrpc: "2.0", ...obj }));
const reply = (id, result) => send({ id, result });
const sessionId = "session-" + process.pid;
let turn = 0,
  pending,
  ignore = false;
if (args[0] === "--version") console.log("1.6.1");
else if (args[0] === "login") process.exit(0);
else if (args.includes("models"))
  console.log(JSON.stringify({ status: "SUCCESS", command: { data: { models: [{}] } } }));
else if (args[0] === "acp") {
  log({ pid: process.pid });
  const update = (update) => send({ method: "session/update", params: { sessionId, update } });
  const done = (text) => {
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hidden" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    reply(pending, { stopReason: "end_turn" });
  };
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params, result } = JSON.parse(line);
    if (method === "initialize") reply(id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
    if (method === "session/new") {
      if (fs.existsSync("stall-open")) continue;
      reply(id, {
        sessionId,
        modes: {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Default" },
            { id: "accept-edits", name: "Edit" },
          ],
        },
      });
    }
    if (method === "session/set_mode" || method === "session/set_model") {
      log(params);
      reply(id, {});
    }
    if (method === "session/prompt") {
      const text = params.prompt[0].text.split("\n").at(-1);
      log({ text, sessionId });
      pending = id;
      turn++;
      if (text === "crash") process.exit(1);
      if (text === "orphan-pipe") {
        const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},5000)"], {
          detached: true,
          stdio: ["ignore", "inherit", "inherit"],
        });
        child.unref();
        process.exit(1);
      }
      if (text === "permission")
        send({
          method: "session/request_permission",
          id: "permission",
          params: {
            sessionId,
            toolCall: { toolCallId: "1", kind: "edit" },
            options: [
              { optionId: "ok", name: "Yes", kind: "allow_once" },
              { optionId: "no", name: "No", kind: "reject_once" },
            ],
          },
        });
      else if (text === "hang") ignore = true;
      else if (text !== "wait") done(text + " " + turn);
    }
    if (id === "permission") done(result.outcome.optionId);
    if (method === "session/cancel" && !ignore) done("late success");
  }
} else if (args.includes("--json-schema")) {
  const dir = args[args.indexOf("--add-dir") + 1];
  const diff = fs.readFileSync(path.join(dir, "review.diff"), "utf8");
  log({ dir, diff });
  if (args.at(-1).endsWith("mutate")) {
    fs.writeFileSync("unexpected", "");
    process.exit(3);
  }
  if (args.at(-1).endsWith("pipes")) {
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},4000)"], {
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.unref();
  }
  if (args.at(-1).endsWith("slow")) setInterval(() => {}, 1000);
  console.log(
    JSON.stringify({
      status: "SUCCESS",
      structured_output: args.at(-1).endsWith("bad")
        ? {}
        : { outcome: "no-issues", overview: "fine", issues: [], unchecked: [] },
    }),
  );
} else process.exit(2);
