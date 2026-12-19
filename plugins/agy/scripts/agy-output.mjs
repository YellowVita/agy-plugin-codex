import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export function readSettings() {
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  const file = path.join(home, ".gemini", "antigravity-cli", "settings.json");
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
    if (!value || typeof value !== "object" || Array.isArray(value))
      return { file, error: "not a JSON object" };
    return { file, settings: value };
  } catch (error) {
    return error?.code === "ENOENT" ? { file, settings: {} } : { file, error: error.message };
  }
}

// agy drops settings that equal its defaults from settings.json, so an unset
// toolPermission means agy's default, request-review.
const SETTING_DEFAULTS = { toolPermission: "request-review" };

export function settingValue(result, key) {
  if (result.error) return "unknown";
  const value = result.settings[key];
  if (typeof value === "string" && value) return value;
  return SETTING_DEFAULTS[key] ?? "default";
}

// agy 1.5.7 made Auto the default Agent Mode (headless -p runs included) where Auto is
// available; choosing Default in /config saves "agentMode": "".
const AUTO_DEFAULT_VERSION = [1, 5, 7];

export function agentModeValue(result, version) {
  if (result.error) return "unknown";
  const value = result.settings.agentMode;
  if (typeof value === "string" && value) return value;
  if (value === "") return "default";
  if (value !== undefined) return "unknown";
  return compareVersions(version, AUTO_DEFAULT_VERSION) >= 0
    ? "auto (agy default; default where Auto is unavailable)"
    : "default";
}

export function compareVersions(actual, minimum) {
  for (let i = 0; i < minimum.length; i += 1) {
    if (actual[i] !== minimum[i]) return actual[i] - minimum[i];
  }
  return 0;
}

export function parsePayload(stdout) {
  const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);
  try {
    const value = JSON.parse(stdout.trim());
    if (isObject(value)) return value;
  } catch {
    // Fall through to the line-based fallback.
  }
  const lines = stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith("{"))
    .reverse();
  for (const line of lines) {
    try {
      const value = JSON.parse(line);
      if (isObject(value)) return value;
    } catch {
      // Try the previous candidate line.
    }
  }
  return null;
}
