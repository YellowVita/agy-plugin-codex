import { randomUUID } from "node:crypto";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { fail } from "./runtime.js";

type Decision = "allow_once" | "reject_once";
type Pending = {
  view: {
    permissionId: string;
    expiresAt: number;
    toolCall: RequestPermissionRequest["toolCall"];
    choices: Decision[];
  };
  settle: (decision?: Decision) => void;
};

// One queue per prompt. Only the head is exposed, even if ACP sends parallel calls.
export class Permissions {
  constructor(private onChange: (pending: boolean) => void) {}
  private queue: Pending[] = [];
  readonly waiters = new Set<() => void>();
  denied = 0;
  approved = 0;
  get current() {
    return this.queue[0]?.view;
  }
  wake() {
    for (const wake of this.waiters) wake();
  }
  ask({ options, toolCall }: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    const unique = (kind: Decision) => {
      const option = options.find((o) => o.kind === kind);
      if (option && options.filter((o) => o.optionId === option.optionId).length === 1)
        return option.optionId;
    };
    const allow = unique("allow_once");
    const reject = unique("reject_once");
    if (signal.aborted || !allow || this.queue.length >= 16 || Buffer.byteLength(JSON.stringify(toolCall)) > 32768) {
      this.denied++;
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    // Keep the actionable inputs, not unrelated tool output or extension metadata.
    const { toolCallId, kind, title, locations, rawInput, content } = toolCall;
    return new Promise((resolve) => {
      const ttl = 120000;
      const withdraw = () => entry.settle();
      const timer = setTimeout(() => entry.settle("reject_once"), ttl);
      const entry: Pending = {
        view: {
          permissionId: randomUUID(),
          expiresAt: Date.now() + ttl,
          toolCall: { toolCallId, kind, title, locations, rawInput, content },
          choices: ["allow_once", "reject_once"],
        },
        settle: (decision) => {
          const index = this.queue.indexOf(entry);
          if (index < 0) return;
          signal.removeEventListener("abort", withdraw);
          clearTimeout(timer);
          this.queue.splice(index, 1);
          this.onChange(this.queue.length > 0);
          if (decision === "allow_once") this.approved++;
          else this.denied++;
          const optionId = decision === "allow_once" ? allow : decision && reject;
          resolve({ outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } });
        },
      };
      this.queue.push(entry);
      this.onChange(true);
      signal.addEventListener("abort", withdraw, { once: true });
      this.wake();
    });
  }
  decide(id: string, decision: Decision) {
    const next = this.queue[0];
    if (!next || next.view.permissionId !== id || Date.now() >= next.view.expiresAt)
      fail("PERMISSION_UNAVAILABLE");
    next.settle(decision);
  }
  cancel() {
    for (const entry of [...this.queue]) entry.settle();
  }
}
