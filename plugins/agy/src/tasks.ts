import { createWatch } from "./watch.js";
import { Permissions } from "./permissions.js";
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
type Conversation = Project & { id: string; options: SessionOptions; session?: Session; busy: boolean; last: number };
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
    selected?: { model?: string; effort?: string };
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
    timer?: NodeJS.Timeout;
    timeout?: boolean;
    bytes: number;
  };
const MAX_ACTIVE = 2;
const grace = 3000;
const executionLimit = 600000;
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
  private queue: Job[] = [];
  private requests = new Map<string, { hash: string; result: Receipt }>();
  private active = 0;
  constructor(private auth: Authorize) {
    setInterval(() => this.prune(), 30000).unref();
  }

  private drop(c: Conversation) {
    c.session?.close();
    this.sessions.delete(c.id);
  }
  private prune() {
    const now = Date.now();
    const idle = [...this.sessions.values()].filter((c) => !c.busy).sort((a, b) => b.last - a.last);
    idle.forEach((c, i) => {
      if (i >= 2 || now - c.last > 600000 || c.session?.closed) this.drop(c);
    });
    let bytes = 0;
    const ended = [...this.jobs.values()].filter((j) => j.end).sort((a, b) => b.end! - a.end!);
    ended.forEach((j, i) => {
      bytes += j.bytes;
      if (i >= 100 || bytes > 16 * 1024 * 1024 || now - j.end! > 1800000) {
        j.watch?.close();
        this.jobs.delete(j.receipt.taskId);
        if (j.requestKey) this.requests.delete(j.requestKey);
      }
    });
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
      if (!c.busy) this.drop(c);
      throw e;
    }
    return this.start({ cwd: c.cwd, ...c.options, prompt, reply: id, requestId });
  }
  async start(input: Request) {
    this.prune();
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
    if (this.queue.length >= 16) fail("QUEUE_FULL");
    if (shutdown.signal.aborted) fail("CANCELLED");
    const { cwd, prompt, model, agentMode, toolPermission } = input;
    let conversation: Conversation | undefined;
    if (input.reply) {
      conversation = this.sessions.get(input.reply);
      if (!conversation || conversation.session?.closed) fail("SESSION_UNAVAILABLE");
      if (conversation.busy) fail("SESSION_BUSY");
      if (conversation.identity !== identity) {
        this.drop(conversation);
        fail("PROJECT_CHANGED");
      }
    } else {
      conversation = {
        cwd, identity, options: { agentMode, toolPermission }, busy: false, id: randomUUID(), last: Date.now(),
      };
      this.sessions.set(conversation.id, conversation);
    }
    conversation.busy = true;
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
      bytes: 0,
    };
    this.jobs.set(receipt.taskId, job);
    this.queue.push(job);
    setImmediate(() => this.pump());
    return receipt;
  }
  private pump() {
    while (!shutdown.signal.aborted && this.active < MAX_ACTIVE && this.queue.length) {
      const job = this.queue.shift()!;
      this.active++;
      void this.execute(job).finally(() => {
        this.active--;
        this.pump();
      });
    }
  }
  private async execute(j: Job) {
    j.state = "starting";
    const c = j.conversation!,
      signal = j.abort.signal;
    const deadline = setTimeout(() => this.stop(j, true), executionLimit);
    try {
      await this.verify(j);
      signal.throwIfAborted();
      if (!c.session) {
        c.session = new Session(c.cwd, c.options);
        await c.session.open(j.receipt.model, j.receipt.effort);
        j.selected = { model: c.session.model, effort: c.session.effort };
      }
      await this.verify(c);
      signal.throwIfAborted();
      j.state = "running";
      j.result = await c.session.prompt(j.prompt!, j);
    } catch (e) {
      j.error = message(e);
    } finally {
      clearTimeout(deadline);
      clearTimeout(j.timer);
      this.complete(j);
    }
  }
  private complete(j: Job) {
    const cancelled = j.abort.signal.aborted;
    if (cancelled) {
      j.result = undefined;
      j.error = j.timeout ? "TIMEOUT" : undefined;
    }
    j.state = j.error ? "failed" : cancelled ? "cancelled" : "succeeded";
    const c = j.conversation;
    if (c) {
      c.last = Date.now();
      c.busy = false;
      if (j.state !== "succeeded" || c.session?.closed) this.drop(c);
    }
    j.end = Date.now();
    j.bytes = Buffer.byteLength(JSON.stringify(j.result ?? null));
    j.prompt = undefined;
    j.conversation = undefined;
    j.watch?.finish();
    j.finish();
    j.permissions.wake();
    this.prune();
  }
  private stop(j: Job, timeout = false) {
    if (j.end || j.abort.signal.aborted) return;
    const queued = j.state === "queued";
    j.state = "cancelling";
    j.timeout = timeout;
    j.permissions.cancel();
    j.abort.abort();
    if (queued) {
      this.queue = this.queue.filter((item) => item !== j);
      this.complete(j);
    } else if (j.conversation?.session) {
      const session = j.conversation.session;
      session.cancel();
      j.timer = setTimeout(() => session.close(), grace);
    }
  }
  private async get(id: string) {
    this.prune();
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
  async permission(id: string, permissionId: string, decision: "allow_once" | "reject_once", signal: AbortSignal) {
    const j = await this.get(id);
    const session = j.conversation?.session;
    if (j.state !== "running" || !session || session.closed) fail("PERMISSION_UNAVAILABLE");
    if (signal.aborted) fail("CANCELLED");
    j.permissions.decide(permissionId, decision);
    return { taskId: id, permissionId, decision };
  }
  async status(id: string) {
    return summary(await this.get(id));
  }
  async wait(id: string, ms: number, signal: AbortSignal) {
    const j = await this.get(id);
    if (!j.end && !j.permissions.current && ms && !signal.aborted)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(wake, ms);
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
    this.prune();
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
