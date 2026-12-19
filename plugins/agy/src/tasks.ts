import { createWatch } from "./watch.js";
import { Permissions, type Decision } from "./permissions.js";
import { randomUUID, createHash } from "node:crypto";
import { Session, type Progress } from "./acp.js";
import {
  directoryId,
  fail,
  message,
  shutdown,
  warning,
  type Authorize,
  type SessionOptions,
} from "./runtime.js";

type State = "queued" | "starting" | "running" | "cancelling" | "cancelled" | "failed" | "succeeded";
type Project = { cwd: string; identity: string };
type Conversation = Project & { id: string; options: SessionOptions; session?: Session; tail: Promise<void> };
type Request = SessionOptions & {
  cwd: string;
  prompt: string;
  model?: string;
  effort?: string;
  requestId?: string;
  reply?: string;
};
type Receipt = SessionOptions & {
  watch?: NonNullable<ReturnType<typeof createWatch>>["info"];
  taskId: string;
  sessionId: string;
  model?: string;
  effort?: string;
  warning?: string;
};
type Job = Progress &
  Project & {
    watch?: ReturnType<typeof createWatch>;
    receipt: Receipt;
    state: State;
    selected?: SessionOptions & { model?: string; effort?: string };
    created: number;
    end?: number;
    result?: string;
    error?: string;
    requestKey?: string;
    conversation?: Conversation;
    abort: AbortController;
    prompt?: string;
    done: Promise<void>;
    finish: () => void;
  };
const stateOf = (j: Job) =>
  j.state === "running" && j.permissions.current ? "awaiting_permission" : j.state;
const summary = (j: Job, details = true) => ({
  ...j.receipt,
  ...j.selected,
  state: stateOf(j),
  permission: details ? j.permissions.current : undefined,
  approved: j.permissions.approved,
  elapsedMs: (j.end ?? Date.now()) - j.created,
  tool: j.tool,
  denied: j.permissions.denied,
  error: j.error,
});

export class Tasks {
  private jobs = new Map<string, Job>();
  private sessions = new Map<string, Conversation>();
  private requests = new Map<string, { hash: string; result: Receipt }>();
  constructor(private auth: Authorize) {}

  private drop(c: Conversation) {
    c.session?.close();
    this.sessions.delete(c.id);
  }
  private async verify(project: Project) {
    if ((await this.auth(project.cwd)) !== project.cwd || directoryId(project.cwd) !== project.identity)
      fail("PROJECT_CHANGED");
  }
  async reply(id: string, prompt: string, requestId?: string) {
    const c = this.sessions.get(id);
    if (!c && requestId) {
      for (const j of this.jobs.values()) {
        if (j.receipt.sessionId === id && j.requestKey === JSON.stringify([j.cwd, j.identity, requestId])) {
          const { agentMode, toolPermission } = j.receipt;
          return this.start({ cwd: j.cwd, agentMode, toolPermission, prompt, reply: id, requestId });
        }
      }
    }
    if (!c) fail("SESSION_UNAVAILABLE");
    try {
      await this.verify(c);
    } catch (e) {
      if (![...this.jobs.values()].some((job) => job.conversation === c)) this.drop(c);
      throw e;
    }
    return this.start({ cwd: c.cwd, ...c.options, prompt, reply: id, requestId });
  }
  async start(input: Request) {
    const cwd = await this.auth(input.cwd);
    if (cwd !== input.cwd) fail("PROJECT_CHANGED");
    const identity = directoryId(cwd);
    const key = input.requestId && JSON.stringify([cwd, identity, input.requestId]);
    if (!key) return this.register(input, identity);
    const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const prev = this.requests.get(key);
    if (prev) {
      if (hash !== prev.hash) fail("REQUEST_CONFLICT");
      return prev.result;
    }
    const result = this.register(input, identity, key);
    this.requests.set(key, { hash, result });
    return result;
  }
  private register(input: Request, identity: string, requestKey?: string) {
    if (shutdown.signal.aborted) fail("CANCELLED");
    const { cwd, prompt, model, agentMode, toolPermission } = input;
    let conversation: Conversation | undefined;
    if (input.reply) {
      conversation = this.sessions.get(input.reply);
      if (!conversation || conversation.session?.closed) fail("SESSION_UNAVAILABLE");
      if (conversation.identity !== identity) {
        this.drop(conversation);
        fail("PROJECT_CHANGED");
      }
    } else {
      conversation = {
        cwd, identity, options: { agentMode, toolPermission }, id: randomUUID(), tail: Promise.resolve(),
      };
      this.sessions.set(conversation.id, conversation);
    }
    const watch = createWatch();
    const receipt: Receipt = {
      watch: watch?.info,
      taskId: randomUUID(),
      sessionId: conversation.id,
      ...conversation.options,
      model: conversation.session?.model ?? model,
      effort: conversation.session?.effort ?? input.effort,
      warning,
    };
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const job: Job = {
      watch,
      receipt,
      identity,
      cwd,
      conversation,
      requestKey,
      prompt,
      state: "queued",
      created: Date.now(),
      done,
      finish,
      abort: new AbortController(),
      permissions: new Permissions((pending) => watch?.update(pending)),
    };
    this.jobs.set(receipt.taskId, job);
    // ACP updates carry a session ID, not a prompt ID. Serialize only within
    // that conversation, accepting follow-ups even while it is busy.
    conversation.tail = conversation.tail.then(async () => {
      if (!job.end) await this.execute(job);
    });
    return receipt;
  }
  private async execute(j: Job) {
    j.state = "starting";
    const c = j.conversation!,
      signal = j.abort.signal;
    try {
      if (!this.sessions.has(c.id) || c.session?.closed) fail("SESSION_UNAVAILABLE");
      await this.verify(j);
      signal.throwIfAborted();
      if (!c.session) {
        c.session = new Session(c.cwd, c.options);
        await c.session.open(j.receipt.model, j.receipt.effort);
      }
      const { model, effort, agentMode, toolPermission } = c.session;
      j.selected = { model, effort, agentMode, toolPermission };
      await this.verify(c);
      signal.throwIfAborted();
      j.state = "running";
      j.result = await c.session.prompt(j.prompt!, j);
    } catch (e) {
      j.error = message(e);
    } finally {
      this.complete(j);
    }
  }
  private complete(j: Job) {
    const cancelled = j.abort.signal.aborted;
    if (cancelled) {
      j.result = undefined;
      j.error = undefined;
    }
    j.state = j.error ? "failed" : cancelled ? "cancelled" : "succeeded";
    const c = j.conversation;
    if (c) {
      if (j.state !== "succeeded" || c.session?.closed) this.drop(c);
    }
    j.end = Date.now();
    j.prompt = undefined;
    j.conversation = undefined;
    j.watch?.update(true);
    j.finish();
    j.permissions.wake();
  }
  private stop(j: Job) {
    if (j.end || j.abort.signal.aborted) return;
    const queued = j.state === "queued";
    j.state = "cancelling";
    j.permissions.cancel();
    j.abort.abort();
    if (queued) {
      j.conversation = undefined;
      this.complete(j);
    } else if (j.conversation?.session) {
      j.conversation.session.cancel();
    }
  }
  private async get(id: string) {
    const j = this.jobs.get(id);
    if (!j) fail("TASK_UNAVAILABLE");
    await this.verify(j);
    return j;
  }
  async cancel(id: string) {
    // Revocation must not prevent stopping this connection's own task.
    // Return only the cancellation state, never project or session metadata.
    const j = this.jobs.get(id);
    if (!j) fail("TASK_UNAVAILABLE");
    this.stop(j);
    return { taskId: id, state: j.state };
  }
  async permission(id: string, permissionId: string, decision: Decision, signal: AbortSignal, optionId?: string) {
    const j = await this.get(id);
    const session = j.conversation?.session;
    if (j.state !== "running" || !session || session.closed) fail("PERMISSION_UNAVAILABLE");
    if (signal.aborted) fail("CANCELLED");
    j.permissions.decide(permissionId, decision, optionId);
    return { taskId: id, permissionId, decision, optionId };
  }
  async status(id: string) {
    return summary(await this.get(id));
  }
  async wait(id: string, ms: number | undefined, signal: AbortSignal) {
    const j = await this.get(id);
    if (!j.end && !j.permissions.current && ms !== 0 && !signal.aborted)
      await new Promise<void>((resolve) => {
        // Node clamps overflowing timers to 1 ms. Split long caller-supplied
        // waits into representable intervals without imposing a deadline.
        let timer: NodeJS.Timeout | undefined;
        function schedule(remaining: number) {
          const interval = Math.min(remaining, 0x7fffffff);
          timer = setTimeout(() => remaining > interval ? schedule(remaining - interval) : wake(), interval);
        }
        if (ms !== undefined) schedule(ms);
        function wake() {
          j.permissions.waiters.delete(wake);
          clearTimeout(timer);
          signal.removeEventListener("abort", wake);
          resolve();
        }
        signal.addEventListener("abort", wake, { once: true });
        j.permissions.waiters.add(wake);
      });
    await this.verify(j);
    return { ...summary(j), result: j.end ? j.result : undefined };
  }
  async list(state?: string) {
    const jobs = [...this.jobs.values()].filter((j) => !state || stateOf(j) === state);
    const allowed = new Map<string, string>();
    for (const dir of new Set(jobs.map((j) => j.cwd))) {
      try {
        if ((await this.auth(dir)) === dir) allowed.set(dir, directoryId(dir));
      } catch {
        /* Revoked or missing projects are not listed. */
      }
    }
    return jobs.filter((j) => allowed.get(j.cwd) === j.identity).map((j) => summary(j, false));
  }
  async close() {
    shutdown.abort();
    for (const j of this.jobs.values()) {
      j.watch?.close();
      this.stop(j);
    }
    for (const c of this.sessions.values()) this.drop(c);
    await Promise.all([...this.jobs.values()].map((j) => j.done));
  }
}
