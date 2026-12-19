import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readSettings, settingValue } from "../scripts/agy-output.mjs";
import type { Permissions } from "./permissions.js";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION, type ClientConnection, type SessionConfigOption } from "@agentclientprotocol/sdk";
import { bin, detached, drainAfterExit, env, fail, kill, message, type SessionOptions } from "./runtime.js";

// MCP shutdown may exit before the child close event arrives.
const profiles = new Set<string>();
function removeProfile(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true });
    profiles.delete(dir);
  } catch {
    console.error("Failed to remove temporary agy profile:", dir);
  }
}
process.once("exit", () => {
  for (const dir of profiles) removeProfile(dir);
});

export interface Progress {
  permissions: Permissions;
  tool?: string;
}

function select(config: SessionConfigOption[], id: string) {
  const option = config.find((o) => o.id === id);
  if (option?.type !== "select") return;
  const choices = option.options.flatMap((o) => "group" in o ? o.options : [o]);
  return { current: option.currentValue, choices };
}

export class Session {
  model?: string;
  effort?: string;
  private child;
  private conn: ClientConnection;
  private id?: string;
  private current?: Progress;
  private output = "";
  private cancelling = false;
  agentMode?: string;
  toolPermission?: string;
  constructor(
    readonly cwd: string,
    options: SessionOptions,
  ) {
    // In agy 1.6.1 the top-level --settings flag does not govern ACP tools.
    const config = readSettings();
    if (config.error || !config.settings) fail("SETTINGS_UNREADABLE");
    const parent = dirname(config.file);
    let dir: string;
    try {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      dir = mkdtempSync(join(parent, "codex-acp-"));
    } catch {
      fail("PROFILE_UNWRITABLE");
    }
    profiles.add(dir);
    const clean = () => removeProfile(dir);
    try {
      const { agentMode, toolPermission } = options;
      const settings = { ...config.settings };
      if (toolPermission !== undefined) settings.toolPermission = toolPermission;
      if (agentMode !== undefined) settings.agentMode = agentMode === "default" ? "" : agentMode;
      // agy 1.6.1 session/new reports "default" even with a saved mode.
      // Apply saved and explicit modes through ACP, leaving an unset mode alone.
      if (typeof settings.agentMode === "string") this.agentMode = settings.agentMode || "default";
      this.toolPermission = toolPermission ?? settingValue(config, "toolPermission");
      writeFileSync(join(dir, "settings.json"), JSON.stringify(settings), { mode: 0o600 });
    } catch {
      clean();
      fail("PROFILE_UNWRITABLE");
    }
    try {
      const args = ["acp", "--cli_dir_name", basename(dir)];
      this.child = spawn(bin, args, {
        cwd,
        env,
        detached,
        windowsHide: true,
        stdio: "pipe",
      });
    } catch (error) {
      clean();
      throw error;
    }
    const child = this.child;
    child.once("close", clean);
    child.stderr.resume();
    child.on("error", () => this.conn?.close());
    child.stdin.on("error", () => this.conn?.close());
    child.once("exit", () => drainAfterExit(child, () => this.conn.close()));
    const app = new ClientApp()
      .onRequest("session/request_permission", ({ params, signal }) => {
        if (!this.current || this.cancelling || this.closed || params.sessionId !== this.id)
          return { outcome: { outcome: "cancelled" } };
        return this.current.permissions.ask(params, signal);
      })
      .onNotification("session/update", ({ params }) => {
        if (!this.current || this.cancelling || params.sessionId !== this.id) return;
        const u = params.update;
        if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") {
          this.output += u.content.text;
        } else if (u.sessionUpdate === "tool_call") this.current.tool = u.kind || "other";
      });
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    this.conn = app.connect(stream);
  }
  get closed() {
    return this.conn.signal.aborted || this.child.exitCode !== null || !!this.child.signalCode;
  }
  async initialize() {
    const result = await this.conn.agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "agy-codex", version: "1" },
    });
    if (result.protocolVersion !== PROTOCOL_VERSION) fail("ACP_VERSION");
    return result;
  }
  private async create() {
    await this.initialize();
    const { agent } = this.conn;
    const result = await agent.request("session/new", { cwd: this.cwd, mcpServers: [] });
    this.id = result.sessionId;
    return result;
  }
  private async configure(configId: "model" | "thought_level", value: string) {
    const error = configId === "model" ? "MODEL_UNAVAILABLE" : "EFFORT_UNAVAILABLE";
    const result = await this.conn.agent.request("session/set_config_option", {
      sessionId: this.id!, configId, value,
    }).catch(() => fail(error));
    if (select(result.configOptions, configId)?.current !== value) fail(error);
    return result.configOptions;
  }
  // Probe only a disposable session. Model changes can reset thought_level.
  async listModels() {
    const config = (await this.create()).configOptions ?? [];
    const catalog = select(config, "model");
    if (!catalog?.choices.length) fail("MODELS_UNAVAILABLE");
    const models = [];
    for (const { value: id, name } of catalog.choices) {
      try {
        const options = id === catalog.current ? config : await this.configure("model", id);
        const efforts = select(options, "thought_level")?.choices.map((o) => o.value) ?? [];
        models.push({ id, name, efforts });
      } catch (e) {
        if (this.closed) fail("MODELS_UNAVAILABLE");
        // null means the probe failed. An empty list means no effort selector.
        models.push({ id, name, efforts: null, error: message(e) });
      }
    }
    return {
      defaultModel: catalog.current,
      defaultEffort: select(config, "thought_level")?.current ?? null,
      models,
    };
  }
  async open(model?: string, effort?: string) {
    const result = await this.create();
    const { sessionId } = result;
    const { agent } = this.conn;
    const modeId = this.agentMode;
    this.agentMode ??= result.modes?.currentModeId;
    if (modeId && result.modes?.currentModeId !== modeId) {
      if (!result.modes?.availableModes.some((m) => m.id === modeId)) fail("MODE_UNAVAILABLE");
      try {
        await agent.request("session/set_mode", { sessionId, modeId });
      } catch {
        fail("MODE_UNAVAILABLE");
      }
    }
    let config = result.configOptions ?? [];
    const catalog = select(config, "model");
    if (model && !catalog) {
      // Older ACP servers only expose session/set_model.
      if (effort) fail("EFFORT_UNAVAILABLE");
      await agent.request("session/set_model", { sessionId, modelId: model })
        .catch(() => fail("MODEL_UNAVAILABLE"));
      this.model = model;
      return;
    }
    if (model && model !== catalog?.current) {
      if (!catalog?.choices.some((o) => o.value === model)) fail("MODEL_UNAVAILABLE");
      config = await this.configure("model", model);
    }
    this.model = select(config, "model")?.current;
    const levels = select(config, "thought_level");
    if (effort) {
      if (!levels?.choices.some((o) => o.value === effort)) fail("EFFORT_UNAVAILABLE");
      if (effort !== levels.current) config = await this.configure("thought_level", effort);
      if (this.model && select(config, "model")?.current !== this.model) fail("MODEL_UNAVAILABLE");
    }
    this.effort = select(config, "thought_level")?.current;
  }
  async prompt(prompt: string, progress: Progress) {
    if (!this.id || this.closed) fail("SESSION_UNAVAILABLE");
    this.current = progress;
    this.cancelling = false;
    this.output = "";
    try {
      const res = await this.conn.agent.request("session/prompt", {
        sessionId: this.id,
        prompt: [{ type: "text", text: prompt }],
      });
      if (res.stopReason !== "end_turn") fail("ACP_STOP_" + res.stopReason);
      if (!this.output.trim()) fail(progress.permissions.denied ? "PERMISSION_DENIED" : "EMPTY_RESPONSE");
      return this.output;
    } finally {
      progress.permissions.cancel();
      this.current = undefined;
      this.output = "";
    }
  }
  cancel() {
    this.cancelling = true;
    this.current?.permissions.cancel();
    if (this.current && this.id)
      void this.conn.agent.notify("session/cancel", { sessionId: this.id }).catch(() => {});
    // A full stdin pipe can block notify indefinitely. Never wait for its write.
    setImmediate(() => this.close());
  }
  close() {
    this.conn.close();
    if (this.child.exitCode === null && !this.child.signalCode) kill(this.child);
  }
}
