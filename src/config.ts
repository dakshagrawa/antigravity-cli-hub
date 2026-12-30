import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type AgyMode = "plan" | "accept-edits";
export type SessionScope = "allowed_roots" | "bridge_only" | "all";

export interface BridgeConfig {
  host: string;
  port: number;
  publicBaseUrl: string;
  allowedRoots: string[];
  maxConcurrentAgyJobs: number;
  agyTurnTimeoutMs: number;
  agyMaxMode: AgyMode;
  agySandbox: boolean;
  sessionScope: SessionScope;
  maxCommandTimeoutSeconds: number;
  maxConcurrentCommandJobs: number;
  allowUnsandboxedCommands: boolean;
  cfAccessTeam: string;
  cfAccessAud: string;
  allowedRedirectUris: string[];
  configDir: string;
  stateDir: string;
}

export const DEFAULT_ALLOWED_REDIRECT_URIS = [
  "https://vertexaisearch.cloud.google.com/oauth-redirect",
  "https://gemini.google.com/*",
  "https://*.googleusercontent.com/*",
  "http://127.0.0.1:*",
  "http://localhost:*",
];

function defaultConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "agy-mcp-bridge");
}

function defaultStateDir(): string {
  const xdg = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(xdg, "agy-mcp-bridge");
}

export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // ignore if unsupported by filesystem
  }
}

export function writePrivateFile(filePath: string, data: string): void {
  ensurePrivateDir(path.dirname(filePath));
  fs.writeFileSync(filePath, data, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore if unsupported
  }
}

export function saveConfig(config: BridgeConfig): void {
  const { configDir, stateDir: _s, ...persisted } = config;
  const configPath = path.join(configDir, "config.json");
  writePrivateFile(configPath, JSON.stringify(persisted, null, 2) + "\n");
}

export function loadOrInitConfig(opts?: {
  configDir?: string;
  stateDir?: string;
}): BridgeConfig {
  const configDir = opts?.configDir ?? defaultConfigDir();
  const stateDir = opts?.stateDir ?? defaultStateDir();
  ensurePrivateDir(configDir);
  ensurePrivateDir(stateDir);

  const defaults: BridgeConfig = {
    host: "127.0.0.1",
    port: 9122,
    publicBaseUrl: (process.env.AGY_MCP_PUBLIC_URL || "http://127.0.0.1:9122").replace(/\/+$/, ""),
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
    configDir,
    stateDir,
  };

  const configPath = path.join(configDir, "config.json");
  if (!fs.existsSync(configPath)) {
    saveConfig(defaults);
    return defaults;
  }

  const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<BridgeConfig>;
  const merged: BridgeConfig = {
    ...defaults,
    ...raw,
    host: "127.0.0.1", // Hard safety invariant: never bind 0.0.0.0
    publicBaseUrl: (raw.publicBaseUrl ?? defaults.publicBaseUrl).replace(/\/+$/, ""),
    agySandbox: raw.agySandbox === true,
    allowUnsandboxedCommands: raw.allowUnsandboxedCommands === true,
    configDir,
    stateDir,
  };

  if (
    !Number.isFinite(merged.maxCommandTimeoutSeconds) ||
    merged.maxCommandTimeoutSeconds < 30 ||
    merged.maxCommandTimeoutSeconds > 3600
  ) {
    merged.maxCommandTimeoutSeconds = 900;
  } else {
    merged.maxCommandTimeoutSeconds = Math.round(merged.maxCommandTimeoutSeconds);
  }
  if (
    !Number.isInteger(merged.maxConcurrentCommandJobs) ||
    merged.maxConcurrentCommandJobs < 1 ||
    merged.maxConcurrentCommandJobs > 10
  ) {
    merged.maxConcurrentCommandJobs = 2;
  }

  if (merged.agyMaxMode !== "plan" && merged.agyMaxMode !== "accept-edits") {
    merged.agyMaxMode = "accept-edits";
  }
  if (!["allowed_roots", "bridge_only", "all"].includes(merged.sessionScope)) {
    merged.sessionScope = "allowed_roots";
  }
  return merged;
}

export function appendAuditLog(stateDir: string, entry: Record<string, unknown>): void {
  ensurePrivateDir(stateDir);
  const auditPath = path.join(stateDir, "audit.jsonl");
  const line = JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + "\n";
  fs.appendFileSync(auditPath, line, { mode: 0o600 });
}
