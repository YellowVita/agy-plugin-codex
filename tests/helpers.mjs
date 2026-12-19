import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function makeTempDir(prefix = "agy-plugin-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function chooseModel({ models, defaultModel, defaultEffort }) {
  const candidates = models.filter((model) => model.efforts?.length);
  const choice = candidates.find((model) => model.id !== defaultModel) ?? candidates[0];
  if (!choice) return;
  const effort = choice.efforts.find((value) => value !== defaultEffort) ?? choice.efforts[0];
  return { model: choice.id, effort };
}
