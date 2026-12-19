import { randomUUID } from "node:crypto";
import type { PermissionOptionKind, RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { fail } from "./runtime.js";

export type Decision = PermissionOptionKind | "cancel";
// Only pass the proposed action and selectable decisions across the MCP boundary.
function permissionView({ toolCall, options }: RequestPermissionRequest) {
  const { toolCallId, kind, title, name, rawInput } = toolCall;
  const locations = toolCall.locations?.map(({ path, line }) => ({ path, line }));
  const content = toolCall.content?.filter((item) => item.type === "diff")
    .map(({ type, path, oldText, newText }) => ({ type, path, oldText, newText }));
  return {
    permissionId: randomUUID(),
    toolCall: { toolCallId, kind, title, name, rawInput, locations, content },
    options: options.map(({ optionId, name, kind }) => ({ optionId, name, kind })),
    choices: options.map((o) => o.kind),
  };
}

type Pending = {
  view: ReturnType<typeof permissionView>;
  settle: (decision?: Decision, optionId?: string) => void;
};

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
  ask(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    if (signal.aborted) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    const { options } = request;
    return new Promise((resolve) => {
      const withdraw = () => entry.settle();
      const entry: Pending = {
        view: permissionView(request),
        settle: (decision = "cancel", optionId) => {
          const index = this.queue.indexOf(entry);
          if (index < 0) return;
          const matches = options.filter((o) => o.kind === decision && (optionId === undefined || o.optionId === optionId));
          const selected = matches[0];
          if (decision !== "cancel" && (matches.length !== 1 ||
              options.filter((o) => o.optionId === selected.optionId).length !== 1))
            fail("PERMISSION_OPTION_UNAVAILABLE");
          if (decision === "cancel" && optionId !== undefined) fail("PERMISSION_OPTION_UNAVAILABLE");
          signal.removeEventListener("abort", withdraw);
          this.queue.splice(index, 1);
          this.onChange(this.queue.length > 0);
          if (decision === "allow_once" || decision === "allow_always") this.approved++;
          else this.denied++;
          resolve({ outcome: decision === "cancel" ? { outcome: "cancelled" } :
            { outcome: "selected", optionId: selected.optionId } });
        },
      };
      this.queue.push(entry);
      this.onChange(true);
      signal.addEventListener("abort", withdraw, { once: true });
      this.wake();
    });
  }
  decide(id: string, decision: Decision, optionId?: string) {
    const next = this.queue[0];
    if (!next || next.view.permissionId !== id) fail("PERMISSION_UNAVAILABLE");
    next.settle(decision, optionId);
  }
  cancel() {
    for (const entry of [...this.queue]) entry.settle();
  }
}
