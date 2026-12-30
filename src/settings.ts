import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import {
  type AgyMode,
  type BridgeConfig,
  DEFAULT_ALLOWED_REDIRECT_URIS,
  saveConfig,
  type SessionScope,
} from "./config.js";
import { normalizeCfTeam, validateCfAud } from "./setup-helpers.js";

export type EditableSettingKey =
  | "maxConcurrentAgyJobs"
  | "agyTurnTimeoutMs"
  | "agyMaxMode"
  | "agySandbox"
  | "sessionScope"
  | "allowedRoots"
  | "maxCommandTimeoutSeconds"
  | "maxConcurrentCommandJobs"
  | "allowUnsandboxedCommands"
  | "port"
  | "publicBaseUrl"
  | "cfAccessTeam"
  | "cfAccessAud"
  | "allowedRedirectUris";

export type SettingGroup = "Antigravity" | "Desktop" | "Network & Auth";

export interface SettingMeta {
  label: string;
  group: SettingGroup;
  description: string;
}

export const SETTING_KEYS: readonly EditableSettingKey[] = [
  "maxConcurrentAgyJobs",
  "agyTurnTimeoutMs",
  "agyMaxMode",
  "agySandbox",
  "sessionScope",
  "allowedRoots",
  "maxCommandTimeoutSeconds",
  "maxConcurrentCommandJobs",
  "allowUnsandboxedCommands",
  "port",
  "publicBaseUrl",
  "cfAccessTeam",
  "cfAccessAud",
  "allowedRedirectUris",
] as const;

export const SETTING_META: Record<EditableSettingKey, SettingMeta> = {
  maxConcurrentAgyJobs: {
    label: "Max concurrent agy jobs",
    group: "Antigravity",
    description: "Simultaneous agy CLI child processes (1-10)",
  },
  agyTurnTimeoutMs: {
    label: "agy turn timeout",
    group: "Antigravity",
    description: "Per-turn timeout (30s to 60m)",
  },
  agyMaxMode: {
    label: "agy max mode",
    group: "Antigravity",
    description: "Permission ceiling (plan or accept-edits)",
  },
  agySandbox: {
    label: "agy --sandbox flag",
    group: "Antigravity",
    description: "Pass --sandbox to agy CLI invocations",
  },
  sessionScope: {
    label: "Session scope",
    group: "Antigravity",
    description: "Which saved sessions remote callers can access",
  },
  allowedRoots: {
    label: "Allowed roots",
    group: "Desktop",
    description: "Directories file tools and commands can modify",
  },
  maxCommandTimeoutSeconds: {
    label: "Max command timeout",
    group: "Desktop",
    description: "Maximum command job lifetime in seconds (30-3600)",
  },
  maxConcurrentCommandJobs: {
    label: "Max command jobs",
    group: "Desktop",
    description: "Simultaneous background command jobs (1-10)",
  },
  allowUnsandboxedCommands: {
    label: "Unsandboxed fallback",
    group: "Desktop",
    description: "Allow interpreters if bwrap is unavailable (less safe)",
  },
  port: {
    label: "Localhost port",
    group: "Network & Auth",
    description: "Port on 127.0.0.1 (1-65535)",
  },
  publicBaseUrl: {
    label: "Public base URL",
    group: "Network & Auth",
    description: "Public HTTPS URL used in OAuth metadata",
  },
  cfAccessTeam: {
    label: "Cloudflare Access team",
    group: "Network & Auth",
    description: "Team subdomain before .cloudflareaccess.com",
  },
  cfAccessAud: {
    label: "Cloudflare Access AUD",
    group: "Network & Auth",
    description: "64-char hex Application Audience tag for /authorize",
  },
  allowedRedirectUris: {
    label: "Allowed redirect URIs",
    group: "Network & Auth",
    description: "Permitted OAuth redirect URI patterns",
  },
};

export type SettingUpdateResult =
  | { ok: true; value: unknown; warning?: string; note?: string }
  | { ok: false; error: string };

export const MIN_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 3_600_000;

function isEditableKey(key: string): key is EditableSettingKey {
  return (SETTING_KEYS as readonly string[]).includes(key);
}

export function expandHome(inputPath: string): string {
  const trimmed = inputPath.trim();
  const home = os.homedir();
  if (trimmed === "~") {
    return path.resolve(home);
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(home, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function compactHome(filePath: string): string {
  const home = os.homedir();
  if (filePath === home) return "~";
  if (filePath.startsWith(home + path.sep)) {
    return "~/" + filePath.slice(home.length + 1);
  }
  return filePath;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return `${ms}ms`;
  if (ms < 1000 || ms % 1000 !== 0) {
    return `${ms}ms`;
  }
  const totalSeconds = ms / 1000;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

export function parseDurationMs(
  input: string,
  bareUnit: "ms" | "minutes" = "ms",
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) {
    return { ok: false, error: "Duration cannot be empty." };
  }
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs)?$/);
  if (!match) {
    return {
      ok: false,
      error: `Invalid duration "${input}". Examples: 10m, 300s, 600000ms, 1h.`,
    };
  }
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, error: "Duration must be a positive number." };
  }
  const unit = match[2];
  let ms: number;
  if (!unit) {
    ms = bareUnit === "minutes" ? amount * 60_000 : amount;
  } else if (unit === "ms") {
    ms = amount;
  } else if (unit === "s" || unit === "sec" || unit === "secs") {
    ms = amount * 1000;
  } else if (unit === "m" || unit === "min" || unit === "mins") {
    ms = amount * 60_000;
  } else {
    ms = amount * 3_600_000;
  }
  const rounded = Math.round(ms);
  if (rounded < MIN_TIMEOUT_MS || rounded > MAX_TIMEOUT_MS) {
    return {
      ok: false,
      error: `Timeout must be between ${formatDuration(MIN_TIMEOUT_MS)} (${MIN_TIMEOUT_MS} ms) and ${formatDuration(MAX_TIMEOUT_MS)} (${MAX_TIMEOUT_MS} ms).`,
    };
  }
  return { ok: true, value: rounded };
}

function parseListInput(rawValue: string): { ok: true; items: string[] } | { ok: false; error: string } {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { ok: false, error: "List cannot be empty." };
  }
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
        return { ok: false, error: "JSON value must be an array of strings." };
      }
      const cleaned = parsed.map((s) => s.trim()).filter(Boolean);
      if (cleaned.length === 0) {
        return { ok: false, error: "List must contain at least one entry." };
      }
      return { ok: true, items: cleaned };
    } catch {
      return { ok: false, error: "Invalid JSON array." };
    }
  }
  const items = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) {
    return { ok: false, error: "List must contain at least one entry." };
  }
  return { ok: true, items };
}

export function getSettingValue(
  config: BridgeConfig,
  key: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (key === "host") {
    return { ok: true, value: config.host };
  }
  if (!isEditableKey(key)) {
    return {
      ok: false,
      error: `Unknown setting "${key}". Valid keys: ${SETTING_KEYS.join(", ")}, host`,
    };
  }
  return { ok: true, value: config[key] };
}

export function formatSettingValue(config: BridgeConfig, key: EditableSettingKey): string {
  switch (key) {
    case "agyTurnTimeoutMs":
      return `${formatDuration(config.agyTurnTimeoutMs)} (${config.agyTurnTimeoutMs} ms)`;
    case "maxCommandTimeoutSeconds":
      return `${formatDuration(config.maxCommandTimeoutSeconds * 1000)} (${config.maxCommandTimeoutSeconds}s)`;
    case "allowedRoots":
      return config.allowedRoots.map(compactHome).join(", ");
    case "allowedRedirectUris": {
      const count = config.allowedRedirectUris.length;
      if (count === 0) return "(none)";
      const joined = config.allowedRedirectUris.join(", ");
      if (joined.length <= 54) return joined;
      let sample = config.allowedRedirectUris[0];
      try {
        sample = new URL(sample.replace(/\*+/g, "x")).host || sample;
      } catch {
        // keep raw pattern
      }
      return `${count} patterns (${sample}, ...)`;
    }
    case "cfAccessTeam":
      return config.cfAccessTeam || "(not set)";
    case "cfAccessAud": {
      const aud = config.cfAccessAud;
      if (!aud) return "(not set)";
      if (aud.length > 22) {
        return `${aud.slice(0, 12)}...${aud.slice(-6)}`;
      }
      return aud;
    }
    default:
      return String(config[key]);
  }
}

export function applySettingValue(
  config: BridgeConfig,
  key: string,
  rawValue: string,
  opts?: { durationBareUnit?: "ms" | "minutes" },
): SettingUpdateResult {
  config.host = "127.0.0.1";

  if (key === "host") {
    return {
      ok: false,
      error: "host is locked to 127.0.0.1 for security and cannot be changed.",
    };
  }

  if (!isEditableKey(key)) {
    return {
      ok: false,
      error: `Unknown setting "${key}". Valid keys: ${SETTING_KEYS.join(", ")}`,
    };
  }

  switch (key) {
    case "maxConcurrentAgyJobs": {
      const trimmed = rawValue.trim();
      if (!/^\d+$/.test(trimmed)) {
        return { ok: false, error: "maxConcurrentAgyJobs must be an integer between 1 and 10." };
      }
      const n = Number(trimmed);
      if (!Number.isInteger(n) || n < 1 || n > 10) {
        return { ok: false, error: "maxConcurrentAgyJobs must be an integer between 1 and 10." };
      }
      config.maxConcurrentAgyJobs = n;
      return {
        ok: true,
        value: n,
        warning:
          n > 4
            ? "Running more than 4 concurrent agy jobs can use significant RAM and CPU."
            : undefined,
      };
    }

    case "agyTurnTimeoutMs": {
      const parsed = parseDurationMs(rawValue, opts?.durationBareUnit ?? "ms");
      if (!parsed.ok) return parsed;
      config.agyTurnTimeoutMs = parsed.value;
      return { ok: true, value: parsed.value };
    }

    case "agyMaxMode": {
      const mode = rawValue.trim().toLowerCase();
      if (mode !== "plan" && mode !== "accept-edits") {
        return { ok: false, error: 'agyMaxMode must be "plan" or "accept-edits".' };
      }
      config.agyMaxMode = mode as AgyMode;
      return { ok: true, value: config.agyMaxMode };
    }

    case "agySandbox": {
      const lower = rawValue.trim().toLowerCase();
      if (["true", "1", "yes", "on"].includes(lower)) {
        config.agySandbox = true;
        return { ok: true, value: true };
      }
      if (["false", "0", "no", "off"].includes(lower)) {
        config.agySandbox = false;
        return { ok: true, value: false };
      }
      return { ok: false, error: 'agySandbox must be true/false (or yes/no, on/off, 1/0).' };
    }

    case "sessionScope": {
      const scope = rawValue.trim().toLowerCase();
      if (scope !== "allowed_roots" && scope !== "bridge_only" && scope !== "all") {
        return {
          ok: false,
          error: 'sessionScope must be "allowed_roots", "bridge_only", or "all".',
        };
      }
      config.sessionScope = scope as SessionScope;
      return { ok: true, value: config.sessionScope };
    }

    case "allowedRoots": {
      const parsed = parseListInput(rawValue);
      if (!parsed.ok) return parsed;
      const expanded = Array.from(new Set(parsed.items.map(expandHome)));
      const missing = expanded.filter((p) => !fs.existsSync(p));
      config.allowedRoots = expanded;
      return {
        ok: true,
        value: expanded,
        warning:
          missing.length > 0
            ? `Directory does not currently exist: ${missing.join(", ")}`
            : undefined,
      };
    }

    case "maxCommandTimeoutSeconds": {
      const trimmed = rawValue.trim();
      let seconds: number;
      if (/^\d+$/.test(trimmed)) {
        seconds = Number(trimmed);
      } else {
        const parsed = parseDurationMs(trimmed, "ms");
        if (!parsed.ok) {
          return {
            ok: false,
            error: "maxCommandTimeoutSeconds must be an integer between 30 and 3600 (or a duration like 15m).",
          };
        }
        seconds = Math.round(parsed.value / 1000);
      }
      if (!Number.isInteger(seconds) || seconds < 30 || seconds > 3600) {
        return { ok: false, error: "maxCommandTimeoutSeconds must be between 30 and 3600 seconds." };
      }
      config.maxCommandTimeoutSeconds = seconds;
      return { ok: true, value: seconds };
    }

    case "maxConcurrentCommandJobs": {
      const trimmed = rawValue.trim();
      if (!/^\d+$/.test(trimmed)) {
        return { ok: false, error: "maxConcurrentCommandJobs must be an integer between 1 and 10." };
      }
      const n = Number(trimmed);
      if (!Number.isInteger(n) || n < 1 || n > 10) {
        return { ok: false, error: "maxConcurrentCommandJobs must be an integer between 1 and 10." };
      }
      config.maxConcurrentCommandJobs = n;
      return {
        ok: true,
        value: n,
        warning:
          n > 4
            ? "Running more than 4 concurrent command jobs can use significant RAM and CPU."
            : undefined,
      };
    }

    case "allowUnsandboxedCommands": {
      const lower = rawValue.trim().toLowerCase();
      if (["true", "1", "yes", "on"].includes(lower)) {
        config.allowUnsandboxedCommands = true;
        return {
          ok: true,
          value: true,
          warning:
            "Only applies when bwrap is unavailable; disables filesystem isolation for interpreters.",
        };
      }
      if (["false", "0", "no", "off"].includes(lower)) {
        config.allowUnsandboxedCommands = false;
        return { ok: true, value: false };
      }
      return {
        ok: false,
        error: "allowUnsandboxedCommands must be true/false (or yes/no, on/off, 1/0).",
      };
    }

    case "port": {
      const trimmed = rawValue.trim();
      if (!/^\d+$/.test(trimmed)) {
        return { ok: false, error: "port must be an integer between 1 and 65535." };
      }
      const n = Number(trimmed);
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        return { ok: false, error: "port must be an integer between 1 and 65535." };
      }
      const changed = config.port !== n;
      config.port = n;
      return {
        ok: true,
        value: n,
        note: changed
          ? "If you use Cloudflare Tunnel, update your tunnel ingress port to match and restart."
          : undefined,
      };
    }

    case "publicBaseUrl": {
      const trimmed = rawValue.trim();
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        return { ok: false, error: `Invalid URL "${trimmed}". Expected http:// or https:// URL.` };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, error: "publicBaseUrl must use http:// or https://." };
      }
      const normalized = trimmed.replace(/\/+$/, "");
      config.publicBaseUrl = normalized;
      return { ok: true, value: normalized };
    }

    case "cfAccessTeam": {
      const trimmed = rawValue.trim();
      if (!trimmed) {
        config.cfAccessTeam = "";
        return { ok: true, value: "" };
      }
      const normalized = normalizeCfTeam(trimmed);
      config.cfAccessTeam = normalized.team;
      return {
        ok: true,
        value: normalized.team,
        note: normalized.changed ? `Normalized to subdomain "${normalized.team}".` : undefined,
      };
    }

    case "cfAccessAud": {
      const trimmed = rawValue.trim();
      if (!trimmed) {
        config.cfAccessAud = "";
        return { ok: true, value: "" };
      }
      const check = validateCfAud(trimmed);
      if (!check.valid) {
        return { ok: false, error: check.warning ?? "Invalid Cloudflare Access AUD tag." };
      }
      config.cfAccessAud = trimmed;
      return { ok: true, value: trimmed };
    }

    case "allowedRedirectUris": {
      const parsed = parseListInput(rawValue);
      if (!parsed.ok) return parsed;
      const invalid = parsed.items.filter(
        (u) => !u.startsWith("https://") && !u.startsWith("http://"),
      );
      if (invalid.length > 0) {
        return {
          ok: false,
          error: `Each redirect URI pattern must start with http:// or https:// (invalid: ${invalid.join(", ")}).`,
        };
      }
      const deduped = Array.from(new Set(parsed.items));
      config.allowedRedirectUris = deduped;
      return { ok: true, value: deduped };
    }
  }
}

function defaultEditableConfig(config: BridgeConfig): BridgeConfig {
  return {
    ...structuredClone(config),
    host: "127.0.0.1",
    port: 9122,
    publicBaseUrl: "http://127.0.0.1:9122",
    allowedRoots: [os.homedir()],
    maxConcurrentAgyJobs: 2,
    agyTurnTimeoutMs: 600_000,
    agyMaxMode: "accept-edits",
    agySandbox: false,
    sessionScope: "allowed_roots",
    maxCommandTimeoutSeconds: 900,
    maxConcurrentCommandJobs: 2,
    allowUnsandboxedCommands: false,
    cfAccessTeam: "",
    cfAccessAud: "",
    allowedRedirectUris: [...DEFAULT_ALLOWED_REDIRECT_URIS],
  };
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function getModifiedKeys(baseline: BridgeConfig, draft: BridgeConfig): Set<EditableSettingKey> {
  const modified = new Set<EditableSettingKey>();
  for (const key of SETTING_KEYS) {
    if (!valuesEqual(baseline[key], draft[key])) {
      modified.add(key);
    }
  }
  return modified;
}

export interface SettingsMenuDeps {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  useColor?: boolean;
  save?: (config: BridgeConfig) => void;
  isServiceActive?: () => boolean;
  restartService?: () => boolean;
  checkHealthz?: (port: number) => Promise<boolean>;
}

export interface SettingsMenuResult {
  saved: boolean;
  restarted: boolean;
  config: BridgeConfig;
}

export async function runSettingsMenu(
  config: BridgeConfig,
  deps?: SettingsMenuDeps,
): Promise<SettingsMenuResult> {
  const input = deps?.input ?? process.stdin;
  const output = deps?.output ?? process.stdout;
  const useColor = deps?.useColor ?? (Boolean(process.stdout.isTTY) && !process.env.NO_COLOR);
  const save = deps?.save ?? saveConfig;
  const isServiceActive = deps?.isServiceActive ?? (() => false);
  const restartService = deps?.restartService ?? (() => false);
  const checkHealthz = deps?.checkHealthz;

  const wrap = (code: string, text: string): string =>
    useColor ? `\x1b[${code}m${text}\x1b[0m` : text;
  const fmt = {
    bold: (s: string) => wrap("1", s),
    dim: (s: string) => wrap("2", s),
    cyan: (s: string) => wrap("36", s),
    green: (s: string) => wrap("32", s),
    yellow: (s: string) => wrap("33", s),
    red: (s: string) => wrap("31", s),
  };

  const writeLine = (line = "") => {
    output.write(line + "\n");
  };

  const baseline = structuredClone(config);
  let draft = structuredClone(config);
  let lastMessage = "";

  const rl = createInterface({ input, output });
  let closed = false;
  rl.on("close", () => {
    closed = true;
  });

  const ask = async (prompt: string): Promise<string | null> => {
    if (closed) return null;
    try {
      return await rl.question(prompt);
    } catch {
      return null;
    }
  };

  const printMenu = () => {
    const modified = getModifiedKeys(baseline, draft);
    writeLine("");
    writeLine(
      `${fmt.bold(fmt.cyan("agyhub settings"))} ${fmt.dim(`(${path.join(draft.configDir, "config.json")})`)}`,
    );
    if (modified.size > 0) {
      writeLine(fmt.yellow(`  ${modified.size} unsaved change${modified.size === 1 ? "" : "s"} (marked with *)`));
    }
    if (lastMessage) {
      writeLine(`  ${lastMessage}`);
      lastMessage = "";
    }

    let currentGroup: SettingGroup | "" = "";
    SETTING_KEYS.forEach((key, idx) => {
      const meta = SETTING_META[key];
      if (meta.group !== currentGroup) {
        currentGroup = meta.group;
        writeLine("");
        writeLine(fmt.bold(currentGroup));
      }
      const num = String(idx + 1).padStart(2, " ");
      const star = modified.has(key) ? fmt.yellow("*") : " ";
      const label = meta.label.padEnd(25, " ");
      const val = formatSettingValue(draft, key);
      writeLine(`  ${fmt.cyan(num)}) ${star} ${label} ${modified.has(key) ? fmt.yellow(val) : val}`);
    });

    writeLine("");
    writeLine(fmt.dim(`  host is locked to ${draft.host} (cannot be changed)`));
    writeLine("");
    writeLine(
      `  ${fmt.cyan(`1-${SETTING_KEYS.length}`)} edit setting   ${fmt.cyan("r")} reset defaults   ${fmt.cyan("s")} save & exit   ${fmt.cyan("q")} quit`,
    );
  };

  const editListSetting = async (
    title: string,
    items: string[],
    opts: {
      defaultItems: string[];
      formatItem: (item: string) => string;
      normalizeAndValidate: (item: string) => { ok: true; value: string; warning?: string } | { ok: false; error: string };
      resetLabel: string;
    },
  ): Promise<string[] | null> => {
    const working = [...items];
    while (true) {
      writeLine("");
      writeLine(fmt.bold(title));
      working.forEach((item, i) => {
        writeLine(`  ${i + 1}) ${opts.formatItem(item)}`);
      });
      writeLine(
        fmt.dim(`  Commands: a (add) | d <n> (remove) | r (reset to ${opts.resetLabel}) | b or Enter (back)`),
      );
      const ans = await ask("> ");
      if (ans === null) return null;
      const cmd = ans.trim();
      if (!cmd || cmd.toLowerCase() === "b") {
        return working;
      }
      if (cmd.toLowerCase() === "r") {
        working.splice(0, working.length, ...opts.defaultItems);
        writeLine(fmt.dim(`  Reset to ${opts.resetLabel}.`));
        continue;
      }
      if (cmd.toLowerCase() === "a") {
        const entry = await ask("  Add entry: ");
        if (entry === null) return null;
        if (!entry.trim()) continue;
        const checked = opts.normalizeAndValidate(entry);
        if (!checked.ok) {
          writeLine(fmt.red(`  ${checked.error}`));
          continue;
        }
        if (working.includes(checked.value)) {
          writeLine(fmt.dim("  Already in list."));
          continue;
        }
        working.push(checked.value);
        if (checked.warning) {
          writeLine(fmt.yellow(`  Warning: ${checked.warning}`));
        }
        continue;
      }
      const delMatch = cmd.match(/^d\s+(\d+)$/i);
      if (delMatch) {
        const idx = Number(delMatch[1]) - 1;
        if (idx < 0 || idx >= working.length) {
          writeLine(fmt.red(`  Invalid index ${delMatch[1]}.`));
          continue;
        }
        if (working.length <= 1) {
          writeLine(fmt.red("  At least one entry must remain."));
          continue;
        }
        const removed = working.splice(idx, 1)[0];
        writeLine(fmt.dim(`  Removed: ${opts.formatItem(removed)}`));
        continue;
      }
      writeLine(fmt.red('  Unknown action. Use "a", "d <n>", "r", or "b".'));
    }
  };

  const commitSave = async (): Promise<SettingsMenuResult> => {
    draft.host = "127.0.0.1";
    save(draft);
    writeLine(fmt.green(`Saved settings to ${path.join(draft.configDir, "config.json")}.`));

    let restarted = false;
    if (isServiceActive()) {
      const ans = await ask("Restart agy-mcp-bridge.service now so changes take effect? [Y/n]: ");
      const normalized = (ans ?? "y").trim().toLowerCase();
      if (normalized !== "n" && normalized !== "no") {
        restarted = restartService();
        if (restarted) {
          if (checkHealthz) {
            const healthy = await checkHealthz(draft.port);
            writeLine(
              healthy
                ? fmt.green(`Service restarted and healthy on http://127.0.0.1:${draft.port}/healthz.`)
                : fmt.yellow("Service restarted (check status with: agyhub status | logs)."),
            );
          } else {
            writeLine(fmt.green("Service restarted."));
          }
        } else {
          writeLine(fmt.red("Service restart failed. Check: agyhub logs"));
        }
      } else {
        writeLine(fmt.dim("Run `agyhub restart` later to apply changes."));
      }
    } else {
      writeLine(fmt.dim("Saved. Changes will apply next time you start agyhub."));
    }
    return { saved: true, restarted, config: draft };
  };

  try {
    while (true) {
      printMenu();
      const rawChoice = await ask("\nSelect> ");
      if (rawChoice === null) {
        return { saved: false, restarted: false, config: baseline };
      }
      const choice = rawChoice.trim().toLowerCase();

      if (choice === "s" || choice === "save") {
        return await commitSave();
      }

      if (choice === "q" || choice === "quit" || choice === "exit") {
        const modified = getModifiedKeys(baseline, draft);
        if (modified.size === 0) {
          writeLine(fmt.dim("No changes made."));
          return { saved: false, restarted: false, config: baseline };
        }
        const ans = await ask("Unsaved changes. Save before quitting? [Y/n/c]: ");
        if (ans === null) {
          return { saved: false, restarted: false, config: baseline };
        }
        const norm = ans.trim().toLowerCase();
        if (norm === "c" || norm === "cancel") {
          continue;
        }
        if (norm === "n" || norm === "no") {
          writeLine(fmt.dim("Discarded unsaved changes."));
          return { saved: false, restarted: false, config: baseline };
        }
        return await commitSave();
      }

      if (choice === "r" || choice === "reset") {
        const ans = await ask(
          "Reset all editable settings to defaults (including publicBaseUrl and Cloudflare Access)? [y/N]: ",
        );
        if (ans === null) {
          return { saved: false, restarted: false, config: baseline };
        }
        const norm = ans.trim().toLowerCase();
        if (norm === "y" || norm === "yes") {
          draft = defaultEditableConfig(draft);
          lastMessage = fmt.yellow("Reset draft to defaults (press s to save).");
        } else {
          lastMessage = fmt.dim("Reset cancelled.");
        }
        continue;
      }

      if (!/^\d+$/.test(choice)) {
        lastMessage = fmt.red(`Unknown choice "${rawChoice.trim()}". Enter 1-${SETTING_KEYS.length}, r, s, or q.`);
        continue;
      }

      const idx = Number(choice) - 1;
      if (idx < 0 || idx >= SETTING_KEYS.length) {
        lastMessage = fmt.red(`Enter a number between 1 and ${SETTING_KEYS.length}.`);
        continue;
      }

      const key = SETTING_KEYS[idx];

      if (key === "agySandbox") {
        draft.agySandbox = !draft.agySandbox;
        lastMessage = fmt.green(`agySandbox toggled to ${draft.agySandbox}.`);
        continue;
      }

      if (key === "allowUnsandboxedCommands") {
        draft.allowUnsandboxedCommands = !draft.allowUnsandboxedCommands;
        lastMessage = draft.allowUnsandboxedCommands
          ? `${fmt.green("allowUnsandboxedCommands toggled to true.")} ${fmt.yellow("Only applies when bwrap is unavailable; disables filesystem isolation for interpreters.")}`
          : fmt.green("allowUnsandboxedCommands toggled to false.");
        continue;
      }

      if (key === "agyMaxMode") {
        writeLine("");
        writeLine(fmt.bold("agy max mode"));
        writeLine(`  1) accept-edits${draft.agyMaxMode === "accept-edits" ? " (current)" : ""}`);
        writeLine(`  2) plan${draft.agyMaxMode === "plan" ? " (current)" : ""}`);
        const ans = await ask("Select [1/2] (Enter to keep): ");
        if (ans === null) return { saved: false, restarted: false, config: baseline };
        const pick = ans.trim();
        if (pick === "1" || pick.toLowerCase() === "accept-edits") {
          draft.agyMaxMode = "accept-edits";
          lastMessage = fmt.green("agyMaxMode set to accept-edits.");
        } else if (pick === "2" || pick.toLowerCase() === "plan") {
          draft.agyMaxMode = "plan";
          lastMessage = fmt.green("agyMaxMode set to plan.");
        } else if (pick) {
          lastMessage = fmt.red(`Invalid choice "${pick}".`);
        }
        continue;
      }

      if (key === "sessionScope") {
        writeLine("");
        writeLine(fmt.bold("Session scope"));
        writeLine(`  1) allowed_roots${draft.sessionScope === "allowed_roots" ? " (current)" : ""}`);
        writeLine(`  2) bridge_only${draft.sessionScope === "bridge_only" ? " (current)" : ""}`);
        writeLine(`  3) all${draft.sessionScope === "all" ? " (current)" : ""}`);
        const ans = await ask("Select [1/2/3] (Enter to keep): ");
        if (ans === null) return { saved: false, restarted: false, config: baseline };
        const pick = ans.trim();
        if (pick === "1" || pick.toLowerCase() === "allowed_roots") {
          draft.sessionScope = "allowed_roots";
          lastMessage = fmt.green("sessionScope set to allowed_roots.");
        } else if (pick === "2" || pick.toLowerCase() === "bridge_only") {
          draft.sessionScope = "bridge_only";
          lastMessage = fmt.green("sessionScope set to bridge_only.");
        } else if (pick === "3" || pick.toLowerCase() === "all") {
          draft.sessionScope = "all";
          lastMessage = fmt.green("sessionScope set to all.");
        } else if (pick) {
          lastMessage = fmt.red(`Invalid choice "${pick}".`);
        }
        continue;
      }

      if (key === "allowedRoots") {
        const updated = await editListSetting("Allowed roots", draft.allowedRoots, {
          defaultItems: [os.homedir()],
          formatItem: compactHome,
          resetLabel: "[~]",
          normalizeAndValidate: (item) => {
            const expanded = expandHome(item);
            return {
              ok: true,
              value: expanded,
              warning: fs.existsSync(expanded) ? undefined : `Directory does not currently exist: ${expanded}`,
            };
          },
        });
        if (updated === null) return { saved: false, restarted: false, config: baseline };
        draft.allowedRoots = updated;
        lastMessage = fmt.dim("Updated allowedRoots.");
        continue;
      }

      if (key === "allowedRedirectUris") {
        const updated = await editListSetting("Allowed redirect URIs", draft.allowedRedirectUris, {
          defaultItems: [...DEFAULT_ALLOWED_REDIRECT_URIS],
          formatItem: (item) => item,
          resetLabel: "defaults",
          normalizeAndValidate: (item) => {
            const trimmed = item.trim();
            if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) {
              return { ok: false, error: "Pattern must start with http:// or https://." };
            }
            return { ok: true, value: trimmed };
          },
        });
        if (updated === null) return { saved: false, restarted: false, config: baseline };
        draft.allowedRedirectUris = updated;
        lastMessage = fmt.dim("Updated allowedRedirectUris.");
        continue;
      }

      if (key === "agyTurnTimeoutMs") {
        const ans = await ask(
          `Turn timeout (e.g. 10m, 300s, or bare minutes; current: ${formatDuration(draft.agyTurnTimeoutMs)}; Enter to keep): `,
        );
        if (ans === null) return { saved: false, restarted: false, config: baseline };
        if (!ans.trim()) continue;
        const res = applySettingValue(draft, key, ans, { durationBareUnit: "minutes" });
        if (!res.ok) {
          lastMessage = fmt.red(res.error);
        } else {
          lastMessage = fmt.green(`agyTurnTimeoutMs set to ${formatSettingValue(draft, key)}.`);
        }
        continue;
      }

      const isOptionalCf = key === "cfAccessTeam" || key === "cfAccessAud";
      const hint = isOptionalCf
        ? ` (current: ${formatSettingValue(draft, key)}; type "clear" to unset, Enter to keep)`
        : ` (current: ${formatSettingValue(draft, key)}; Enter to keep)`;
      const ans = await ask(`${SETTING_META[key].label}${hint}: `);
      if (ans === null) return { saved: false, restarted: false, config: baseline };
      const trimmed = ans.trim();
      if (!trimmed) continue;

      const valueToApply = isOptionalCf && trimmed.toLowerCase() === "clear" ? "" : trimmed;
      const res = applySettingValue(draft, key, valueToApply);
      if (!res.ok) {
        lastMessage = fmt.red(res.error);
        continue;
      }
      const notes = [res.warning, res.note].filter(Boolean).join(" ");
      lastMessage = notes
        ? `${fmt.green(`${key} updated.`)} ${fmt.yellow(notes)}`
        : fmt.green(`${key} set to ${formatSettingValue(draft, key)}.`);
    }
  } finally {
    rl.close();
  }
}
