import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION, type ClientConnection } from "@agentclientprotocol/sdk";
import { bin, detached, env, fail, guard, kill, policy, type Mode } from "./runtime.js";

export interface Progress {
  denied: number;
  tool?: string;
  changedDuringReview?: boolean;
}

export class Session {
  private child;
  private conn: ClientConnection;
  private id?: string;
  private current?: Progress;
  private output = "";
  private cancelling = false;
  private overflow = false;
  constructor(
    readonly cwd: string,
    readonly mode: Mode,
  ) {
    policy(mode);
    const child = (this.child = spawn(bin, ["acp", "--sandbox"], {
      cwd,
      env,
      detached,
      windowsHide: true,
      stdio: "pipe",
    }));
    child.stderr.resume();
    child.on("error", () => this.conn?.close());
    child.stdin.on("error", () => this.conn?.close());
    child.once("exit", () => {
      if (detached) kill(child);
      // Drain the final protocol frames, but don't wait for an unrelated
      // descendant holding inherited pipes to exit.
      const drain = setTimeout(() => {
        this.conn.close();
        child.stdout.destroy();
        child.stderr.destroy();
      }, 1000);
      child.once("close", () => clearTimeout(drain));
    });
    const app = new ClientApp()
      .onRequest("session/request_permission", ({ params }) => {
        if (!this.current || this.cancelling || params.sessionId !== this.id)
          return { outcome: { outcome: "cancelled" } };
        // Never grant persistent access. Edits in write mode use agy's scoped accept-edits.
        this.current.denied++;
        const reject = params.options.find((o) => o.kind === "reject_once");
        return {
          outcome: reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" },
        };
      })
      .onNotification("session/update", ({ params }) => {
        if (!this.current || this.cancelling || params.sessionId !== this.id) return;
        const u = params.update;
        if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") {
          this.output += u.content.text;
          if (this.output.length > 1024 * 1024) {
            this.overflow = true;
            this.close();
          }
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
  async open(model?: string) {
    await this.initialize();
    const { agent } = this.conn;
    const result = await agent.request("session/new", { cwd: this.cwd, mcpServers: [] });
    const sessionId = (this.id = result.sessionId);
    const modeId = this.mode === "write" ? "accept-edits" : "default";
    if (!result.modes?.availableModes.some((m) => m.id === modeId)) fail("MODE_UNAVAILABLE");
    if (result.modes.currentModeId !== modeId) await agent.request("session/set_mode", { sessionId, modeId });
    if (model) await agent.request("session/set_model", { sessionId, modelId: model });
  }
  async prompt(prompt: string, progress: Progress) {
    if (!this.id || this.closed) fail("SESSION_UNAVAILABLE");
    this.current = progress;
    this.cancelling = false;
    this.output = "";
    try {
      const res = await this.conn.agent.request("session/prompt", {
        sessionId: this.id,
        prompt: [{ type: "text", text: (this.mode === "write" ? "" : guard) + prompt }],
      });
      if (res.stopReason !== "end_turn") fail("ACP_STOP_" + res.stopReason);
      if (!this.output.trim()) fail(progress.denied ? "PERMISSION_DENIED" : "EMPTY_RESPONSE");
      return this.output;
    } catch (e) {
      if (this.overflow) fail("OUTPUT_LIMIT");
      throw e;
    } finally {
      this.current = undefined;
      this.output = "";
    }
  }
  cancel() {
    this.cancelling = true;
    if (this.current && this.id)
      void this.conn.agent.notify("session/cancel", { sessionId: this.id }).catch(() => this.close());
    else this.close();
  }
  close() {
    this.conn.close();
    if (this.child.exitCode === null && !this.child.signalCode) kill(this.child);
  }
}
