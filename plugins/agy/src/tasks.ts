import { randomUUID, createHash } from "node:crypto";
import { Session, type Progress } from "./acp.js";
import { Review, gitRoot, type Options } from "./reviews.js";
import {
  directoryId,
  fail,
  message,
  policy,
  shutdown,
  warning,
  type Authorize,
  type Mode,
} from "./runtime.js";

type State = "queued" | "starting" | "running" | "cancelling" | "cancelled" | "failed" | "succeeded";
type Project = { cwd: string; identity: string };
type Conversation = Project & { id: string; mode: Mode; session?: Session; busy: boolean; last: number };
type Request = {
  cwd: string;
  mode: Mode;
  prompt?: string;
  model?: string;
  requestId?: string;
  review?: Options;
  reply?: string;
};
type Receipt = {
  taskId: string;
  sessionId?: string;
  snapshotId?: string;
  scope?: string;
  head?: string | null;
  warning?: string;
};
type Job = Progress &
  Project & {
    receipt: Receipt;
    mode: Mode;
    state: State;
    created: number;
    end?: number;
    result?: unknown;
    error?: string;
    requestKey?: string;
    conversation?: Conversation;
    review?: Review;
    abort: AbortController;
    prompt?: string;
    model?: string;
    done: Promise<void>;
    finish: () => void;
    timer?: NodeJS.Timeout;
    timeout?: boolean;
    bytes: number;
  };
const MAX_ACTIVE = 2;
const grace = 3000;
const executionLimit = 600000;
const summary = (j: Job) => ({
  ...j.receipt,
  state: j.state,
  elapsedMs: (j.end ?? Date.now()) - j.created,
  tool: j.tool,
  denied: j.denied,
  error: j.error,
  changedDuringReview: j.changedDuringReview,
});

export class Tasks {
  private jobs = new Map<string, Job>();
  private sessions = new Map<string, Conversation>();
  private queue: Job[] = [];
  private requests = new Map<string, { hash: string; result: Promise<Receipt> }>();
  private active = 0;
  private preparing = new Set<Promise<Receipt>>();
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
          return this.start({ cwd: j.cwd, mode: j.mode, prompt, reply: id, requestId });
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
    return this.start({ cwd: c.cwd, mode: c.mode, prompt, reply: id, requestId });
  }
  async start(input: Request) {
    this.prune();
    const cwd = await this.auth(input.cwd);
    if (cwd !== input.cwd) fail("PROJECT_CHANGED");
    policy(input.mode);
    const identity = directoryId(cwd);
    const key = input.requestId && JSON.stringify([cwd, identity, input.requestId]);
    if (!key) return this.register(input, identity);
    const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const prev = this.requests.get(key);
    if (prev) {
      if (hash !== prev.hash) fail("REQUEST_CONFLICT");
      return prev.result;
    }
    const result = this.register(input, identity, key).catch((e) => {
      this.requests.delete(key);
      throw e;
    });
    this.requests.set(key, { hash, result });
    return result;
  }
  private register(input: Request, identity: string, requestKey?: string) {
    const pending = this.prepare(input, identity, requestKey);
    this.preparing.add(pending);
    const forget = () => this.preparing.delete(pending);
    pending.then(forget, forget);
    return pending;
  }
  private async prepare(input: Request, identity: string, requestKey?: string): Promise<Receipt> {
    if (this.queue.length + this.preparing.size >= 16) fail("QUEUE_FULL");
    if (shutdown.signal.aborted) fail("CANCELLED");
    const { cwd, prompt, model, mode } = input;
    const receipt: Receipt = { taskId: randomUUID(), warning: mode === "read" ? warning : undefined };
    let conversation: Conversation | undefined;
    let review: Review | undefined;
    if (input.review) {
      review = new Review(cwd, input.review);
      try {
        const snap = await review.prepare();
        if (shutdown.signal.aborted) fail("CANCELLED");
        Object.assign(receipt, { snapshotId: snap.snapshotId, scope: snap.target.label, head: snap.head });
      } catch (e) {
        await review.clean();
        throw e;
      }
    } else {
      if (input.reply) {
        conversation = this.sessions.get(input.reply);
        if (!conversation || conversation.session?.closed) fail("SESSION_UNAVAILABLE");
        if (conversation.busy) fail("SESSION_BUSY");
        if (conversation.identity !== identity) {
          this.drop(conversation);
          fail("PROJECT_CHANGED");
        }
      } else {
        conversation = { cwd, identity, mode, busy: false, id: randomUUID(), last: Date.now() };
        this.sessions.set(conversation.id, conversation);
      }
      conversation.busy = true;
      receipt.sessionId = conversation.id;
    }
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const job: Job = {
      receipt,
      identity,
      mode,
      cwd,
      conversation,
      review,
      requestKey,
      prompt,
      model,
      state: "queued",
      created: Date.now(),
      done,
      finish,
      abort: new AbortController(),
      denied: 0,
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
    const c = j.conversation,
      signal = j.abort.signal;
    const deadline = setTimeout(() => this.stop(j, true), executionLimit);
    try {
      await this.verify(j);
      signal.throwIfAborted();
      if (c) {
        if (!c.session) {
          c.session = new Session(c.cwd, c.mode);
          await c.session.open(j.model);
        }
        await this.verify(c);
        signal.throwIfAborted();
        j.state = "running";
        j.result = await c.session.prompt(j.prompt!, j);
      } else {
        if ((await gitRoot(j.cwd, this.auth)) !== j.cwd) fail("PROJECT_CHANGED");
        signal.throwIfAborted();
        j.state = "running";
        j.result = await j.review!.execute(signal, j, () => this.verify(j));
      }
    } catch (e) {
      j.error = message(e);
    } finally {
      clearTimeout(deadline);
      clearTimeout(j.timer);
      await this.complete(j);
    }
  }
  private async complete(j: Job) {
    try {
      await j.review?.clean();
    } catch {
      j.error = "CLEANUP_FAILED";
    }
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
    j.review = undefined;
    j.conversation = undefined;
    j.finish();
    this.prune();
  }
  private stop(j: Job, timeout = false) {
    if (j.end || j.abort.signal.aborted) return;
    const queued = j.state === "queued";
    j.state = "cancelling";
    j.timeout = timeout;
    j.abort.abort();
    if (queued) {
      this.queue = this.queue.filter((item) => item !== j);
      void this.complete(j);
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
  async status(id: string) {
    return summary(await this.get(id));
  }
  async wait(id: string, ms: number, signal: AbortSignal) {
    const j = await this.get(id);
    if (!j.end && ms && !signal.aborted)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(wake, ms);
        function wake() {
          clearTimeout(timer);
          signal.removeEventListener("abort", wake);
          resolve();
        }
        signal.addEventListener("abort", wake, { once: true });
        void j.done.then(wake);
      });
    await this.verify(j);
    return { ...summary(j), result: j.end ? j.result : undefined };
  }
  async list(state?: string) {
    this.prune();
    const jobs = [...this.jobs.values()].filter((j) => !state || j.state === state);
    const allowed = new Map<string, string>();
    for (const dir of new Set(jobs.map((j) => j.cwd))) {
      try {
        if ((await this.auth(dir)) === dir) allowed.set(dir, directoryId(dir));
      } catch {
        /* Revoked or missing projects are not listed. */
      }
    }
    return jobs.filter((j) => allowed.get(j.cwd) === j.identity).map(summary);
  }
  async close() {
    shutdown.abort();
    for (const j of this.jobs.values()) this.stop(j);
    for (const c of this.sessions.values()) this.drop(c);
    await Promise.allSettled([...this.preparing]);
    await Promise.all([...this.jobs.values()].map((j) => j.done));
  }
}
