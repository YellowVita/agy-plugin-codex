import { parsePayload } from "../scripts/agy-output.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { reviewPrompt, reviewTempPrefix, validateResult } from "../scripts/review.mjs";
import { bin, fail, guard, plugin, run, type Authorize } from "./runtime.js";
import type { Progress } from "./acp.js";

export type Options = { base?: string; staged?: boolean; dryRun?: boolean; focus?: string };
export interface Snapshot {
  snapshotId: string;
  statusId: string;
  head: string | null;
  files: string[];
  omitted: string[];
  target: { label: string; args: string[] };
}

export async function gitRoot(cwd: string, auth: Authorize) {
  const root = await run("git", ["rev-parse", "--show-toplevel"], cwd);
  if (root.code !== 0) fail("NOT_GIT_REPOSITORY");
  return auth(root.data.replace(/\r?\n$/, ""));
}

export class Review {
  private dir?: string;
  private file?: string;
  private snapshot?: Snapshot;
  constructor(
    private cwd: string,
    private opts: Options,
  ) {}
  async clean() {
    if (this.dir) await rm(this.dir, { recursive: true, force: true });
  }
  private async collect(file?: string, signal?: AbortSignal): Promise<Snapshot> {
    const { base, staged, dryRun } = this.opts;
    const { code, data } = await run(
      process.execPath,
      [path.join(plugin, "scripts/snapshot.mjs"), JSON.stringify({ base, staged, dryRun, file })],
      this.cwd,
      signal,
    );
    const result = JSON.parse(data);
    if (code !== 0) fail(result.error || "GIT_SNAPSHOT_FAILED");
    return result;
  }
  async prepare() {
    if (this.opts.dryRun) return this.collect();
    this.dir = await mkdtemp(reviewTempPrefix(this.cwd));
    this.file = path.join(this.dir, "review.diff");
    const snapshot = (this.snapshot = await this.collect(this.file));
    if (snapshot.snapshotId !== (await this.collect()).snapshotId) fail("SNAPSHOT_CHANGED");
    return snapshot;
  }
  async execute(signal: AbortSignal, progress: Progress, verify: () => Promise<void>) {
    const snap = this.snapshot!;
    const before = await this.collect(undefined, signal);
    if (snap.snapshotId !== before.snapshotId) fail("SNAPSHOT_CHANGED");
    if (!snap.files.length) return { empty: true, omitted: snap.omitted };
    await verify();
    const prompt = guard + reviewPrompt(this.file!, snap.target, this.opts.focus);
    try {
      const { code, data } = await run(
        bin,
        [
          "--output-format",
          "json",
          "--disable-slash-commands",
          "--sandbox",
          "--add-dir",
          this.dir!,
          "--json-schema",
          path.join(plugin, "schemas/review-result.schema.json"),
          "-p",
          prompt,
        ],
        this.cwd,
        signal,
        600000,
      );
      if (code !== 0) fail("REVIEW_FAILED");
      const payload = parsePayload(data);
      if (!payload) fail("INVALID_REVIEW_RESULT");
      progress.denied = payload.denied_actions?.length || 0;
      if (
        payload.status !== "SUCCESS" ||
        payload.finished_reason ||
        !validateResult(payload.structured_output)
      )
        fail("INVALID_REVIEW_RESULT");
      return { review: payload.structured_output, omitted: snap.omitted };
    } finally {
      // Recheck even after cancellation. Failure to inspect also requires attention.
      const after = await verify()
        .then(() => this.collect())
        .catch(() => null);
      progress.changedDuringReview =
        !after || after.snapshotId !== snap.snapshotId || after.statusId !== before.statusId;
    }
  }
}
