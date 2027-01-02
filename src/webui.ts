import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { type AuthManager } from "./auth.js";
import { type BridgeConfig, saveConfig } from "./config.js";
import { probeBwrap } from "./guard.js";
import {
  applySettingValue,
  type EditableSettingKey,
  SETTING_KEYS,
  SETTING_META,
} from "./settings.js";
import {
  type CloudflaredEnvironment,
  detectCloudflaredEnvironment,
  normalizeCfTeam,
  validateCfAud,
} from "./setup-helpers.js";

export type WebUiTab = "setup" | "status" | "settings" | "tokens";

export interface DoctorCheck {
  status: "ok" | "warn" | "fail";
  label: string;
  detail: string;
}

export interface WebUiDeps {
  config: BridgeConfig;
  auth: AuthManager;
  versionInfo: { version: string; sha?: string };
  initialTab?: WebUiTab;
  sessionToken?: string;
  hasBinary?: (name: string) => boolean;
  probeBwrap?: () => boolean;
  detectCloudflaredEnvironment?: () => CloudflaredEnvironment;
  isSystemdUserActive?: () => boolean;
  isServiceActive?: () => boolean;
  installService?: () => { unitPath: string; ctlPath: string };
  enableService?: () => boolean;
  controlService?: (action: "start" | "stop" | "restart") => { ok: boolean; error?: string };
  readLogs?: (lines?: number) => { ok: boolean; lines: string[]; error?: string };
  checkHealthz?: (url: string) => Promise<boolean>;
  onShutdown?: () => void;
}

export interface WebUiServerHandle {
  server: http.Server;
  token: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 256 * 1024;
const LOCAL_HOST_RE = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;
const LOCAL_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;

function defaultHasBinary(name: string): boolean {
  const res = spawnSync("which", [name], { stdio: "ignore" });
  return res.status === 0;
}

export function canOpenBrowser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  hasBin: (name: string) => boolean = defaultHasBinary,
): boolean {
  if (platform === "win32") return true;
  if (platform === "darwin") {
    return !env.SSH_CONNECTION && !env.SSH_TTY;
  }
  const hasDisplay = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  if (!hasDisplay) return false;
  return hasBin("xdg-open") || hasBin("gio");
}

export function openBrowserUrl(
  url: string,
  platform: NodeJS.Platform = process.platform,
  hasBin: (name: string) => boolean = defaultHasBinary,
): boolean {
  try {
    let bin: string;
    let args: string[];
    if (platform === "darwin") {
      bin = "open";
      args = [url];
    } else if (platform === "win32") {
      bin = "cmd";
      args = ["/c", "start", "", url];
    } else if (hasBin("xdg-open")) {
      bin = "xdg-open";
      args = [url];
    } else if (hasBin("gio")) {
      bin = "gio";
      args = ["open", url];
    } else {
      return false;
    }
    const child = spawn(bin, args, { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body exceeds 256 KB limit");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object");
  }
  return parsed as Record<string, unknown>;
}

function buildCloudflareIngressYaml(opts: {
  host: string;
  port: number;
  team: string;
  aud: string;
}): string {
  const team = opts.team || "<YOUR_TEAM>";
  const aud = opts.aud || "<YOUR_ACCESS_AUD_TAG>";
  return [
    `  - hostname: ${opts.host}`,
    `    path: ^/authorize`,
    `    service: http://127.0.0.1:${opts.port}`,
    `    originRequest:`,
    `      httpHostHeader: ${opts.host}`,
    `      access:`,
    `        required: true`,
    `        teamName: ${team}`,
    `        audTag:`,
    `          - ${aud}`,
    `  - hostname: ${opts.host}`,
    `    service: http://127.0.0.1:${opts.port}`,
    `    originRequest:`,
    `      httpHostHeader: ${opts.host}`,
  ].join("\n");
}

function buildSetupNextSteps(opts: {
  mode: "cloudflare" | "local";
  config: BridgeConfig;
  cfEnv: CloudflaredEnvironment;
  serviceStarted: boolean;
}): {
  mode: "cloudflare" | "local";
  mcpUrl: string;
  host?: string;
  dnsCommand?: string;
  cfMode?: CloudflaredEnvironment["mode"];
  cfConfigPath?: string;
  ingressYaml?: string;
  validateCommand?: string;
  testRuleCommand?: string;
  needsAudSetup?: boolean;
  serviceStarted: boolean;
} {
  if (opts.mode === "local") {
    return {
      mode: "local",
      mcpUrl: `http://127.0.0.1:${opts.config.port}/mcp`,
      serviceStarted: opts.serviceStarted,
    };
  }

  let host = "agy.yourdomain.com";
  try {
    host = new URL(opts.config.publicBaseUrl).host;
  } catch {
    // fallback
  }
  const tunnelName = opts.cfEnv.existingTunnels[0] ?? "<TUNNEL_NAME>";
  const cfgPath = opts.cfEnv.configPath ?? "~/.cloudflared/config.yml";

  return {
    mode: "cloudflare",
    mcpUrl: `${opts.config.publicBaseUrl}/mcp`,
    host,
    dnsCommand: `cloudflared tunnel route dns ${tunnelName} ${host}`,
    cfMode: opts.cfEnv.mode,
    cfConfigPath: opts.cfEnv.configPath,
    ingressYaml: buildCloudflareIngressYaml({
      host,
      port: opts.config.port,
      team: opts.config.cfAccessTeam,
      aud: opts.config.cfAccessAud,
    }),
    validateCommand: `cloudflared tunnel --config ${cfgPath} ingress validate`,
    testRuleCommand: `cloudflared tunnel --config ${cfgPath} ingress rule ${opts.config.publicBaseUrl}/authorize`,
    needsAudSetup: !opts.config.cfAccessAud,
    serviceStarted: opts.serviceStarted,
  };
}

async function collectDiagnostics(deps: Required<Pick<
  WebUiDeps,
  | "config"
  | "auth"
  | "versionInfo"
  | "hasBinary"
  | "probeBwrap"
  | "detectCloudflaredEnvironment"
  | "isSystemdUserActive"
  | "isServiceActive"
  | "checkHealthz"
>>): Promise<{
  version: string;
  sha?: string;
  config: Omit<BridgeConfig, "configDir" | "stateDir"> & { configFile: string; stateDir: string };
  env: {
    nodeVersion: string;
    agyInstalled: boolean;
    bwrapActive: boolean;
    cloudflaredInstalled: boolean;
    cfEnv: CloudflaredEnvironment;
    systemdUserActive: boolean;
    serviceActive: boolean;
    localHealthy: boolean;
    publicHealthy: boolean | null;
  };
  doctor: DoctorCheck[];
  tokens: Array<{ id: string; label: string; createdAt: string }>;
  settingMeta: typeof SETTING_META;
  settingKeys: readonly EditableSettingKey[];
}> {
  const { config, auth } = deps;
  const agyInstalled = deps.hasBinary("agy");
  const bwrapActive = deps.probeBwrap();
  const cloudflaredInstalled = deps.hasBinary("cloudflared");
  const cfEnv: CloudflaredEnvironment = cloudflaredInstalled
    ? deps.detectCloudflaredEnvironment()
    : { mode: "none", existingTunnels: [] };
  const systemdUserActive = deps.isSystemdUserActive();
  const serviceActive = systemdUserActive ? deps.isServiceActive() : false;

  const localHealthy = await deps.checkHealthz(`http://127.0.0.1:${config.port}/healthz`);
  const publicHealthy = config.publicBaseUrl.startsWith("https://")
    ? await deps.checkHealthz(`${config.publicBaseUrl}/healthz`)
    : null;

  const doctor: DoctorCheck[] = [];
  const major = Number(process.versions.node.split(".")[0]);
  doctor.push({
    status: major >= 20 ? "ok" : "fail",
    label: "Node.js",
    detail: major >= 20 ? `${process.version}` : `${process.version} (>= 20 required)`,
  });
  doctor.push({
    status: agyInstalled ? "ok" : "warn",
    label: "Antigravity CLI (agy)",
    detail: agyInstalled ? "Found in PATH" : "Not found (desktop tools still work)",
  });
  doctor.push({
    status: bwrapActive ? "ok" : "warn",
    label: "Command Sandbox",
    detail: bwrapActive
      ? "bwrap active (secret dirs hidden, ~ and /tmp writable)"
      : "bwrap unavailable (using fail-closed command allowlist)",
  });
  doctor.push({
    status: cloudflaredInstalled ? "ok" : "warn",
    label: "cloudflared",
    detail: !cloudflaredInstalled
      ? "Not installed (only needed for Gemini Web/Mobile)"
      : cfEnv.mode === "token"
        ? "Dashboard-managed --token tunnel detected"
        : cfEnv.mode === "local"
          ? `Local config${cfEnv.configPath ? ` (${cfEnv.configPath})` : ""}`
          : "Installed (no running tunnel detected)",
  });
  doctor.push({
    status: systemdUserActive ? (serviceActive ? "ok" : "warn") : "warn",
    label: "systemd --user",
    detail: !systemdUserActive
      ? "Inactive (run foreground with: agyhub start)"
      : serviceActive
        ? "Active (agy-mcp-bridge.service running)"
        : "Active (agy-mcp-bridge.service stopped)",
  });

  const configPath = path.join(config.configDir, "config.json");
  if (fs.existsSync(configPath)) {
    const mode = (fs.statSync(configPath).mode & 0o777).toString(8);
    doctor.push({
      status: mode === "600" ? "ok" : "warn",
      label: "Config file",
      detail: mode === "600" ? `${configPath} (0600)` : `${configPath} (0${mode}, recommended 0600)`,
    });
  } else {
    doctor.push({
      status: "warn",
      label: "Config file",
      detail: `Missing (${configPath})`,
    });
  }

  if (config.cfAccessTeam) {
    const norm = normalizeCfTeam(config.cfAccessTeam);
    doctor.push({
      status: norm.changed ? "warn" : "ok",
      label: "Cloudflare Access Team",
      detail: norm.changed
        ? `"${config.cfAccessTeam}" should be subdomain "${norm.team}"`
        : config.cfAccessTeam,
    });
  }
  if (config.cfAccessAud) {
    const aud = validateCfAud(config.cfAccessAud);
    doctor.push({
      status: aud.valid ? "ok" : "warn",
      label: "Cloudflare Access AUD",
      detail: aud.valid ? "Valid 64-char hex AUD tag" : (aud.warning ?? "Invalid AUD tag"),
    });
  }

  doctor.push({
    status: localHealthy ? "ok" : "fail",
    label: "Local /healthz",
    detail: localHealthy
      ? `Reachable at http://127.0.0.1:${config.port}/healthz`
      : `Unreachable on port ${config.port}`,
  });

  if (publicHealthy !== null) {
    doctor.push({
      status: publicHealthy ? "ok" : "fail",
      label: "Public /healthz",
      detail: publicHealthy
        ? `Reachable at ${config.publicBaseUrl}/healthz`
        : `Unreachable at ${config.publicBaseUrl}/healthz`,
    });
  }

  const { configDir, stateDir, ...publicConfig } = config;
  return {
    version: deps.versionInfo.version,
    sha: deps.versionInfo.sha,
    config: {
      ...publicConfig,
      configFile: configPath,
      stateDir,
    },
    env: {
      nodeVersion: process.version,
      agyInstalled,
      bwrapActive,
      cloudflaredInstalled,
      cfEnv,
      systemdUserActive,
      serviceActive,
      localHealthy,
      publicHealthy,
    },
    doctor,
    tokens: auth.listTokens(),
    settingMeta: SETTING_META,
    settingKeys: SETTING_KEYS,
  };
}

function renderHtml(initialTab: WebUiTab): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>agyhub — Local Setup &amp; Control Panel</title>
<style>
  :root {
    --bg: #f8fafc;
    --surface: #ffffff;
    --surface-2: #f1f5f9;
    --border: #e2e8f0;
    --text: #0f172a;
    --muted: #475569;
    --accent: #2563eb;
    --accent-hover: #1d4ed8;
    --ok-bg: #dcfce7;
    --ok-fg: #166534;
    --warn-bg: #fef3c7;
    --warn-fg: #92400e;
    --fail-bg: #fee2e2;
    --fail-fg: #991b1b;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0b1120;
      --surface: #111827;
      --surface-2: #1e293b;
      --border: #273449;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #3b82f6;
      --accent-hover: #60a5fa;
      --ok-bg: #052e16;
      --ok-fg: #86efac;
      --warn-bg: #451a03;
      --warn-fg: #fcd34d;
      --fail-bg: #450a0a;
      --fail-fg: #fca5a5;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: var(--sans);
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
  }
  .shell { max-width: 960px; margin: 0 auto; padding: 24px 20px 64px; }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-bottom: 16px;
    border-bottom: 1px solid var(--border);
  }
  .brand { display: flex; align-items: baseline; gap: 10px; }
  .brand h1 { margin: 0; font-size: 1.35rem; letter-spacing: -0.02em; }
  .ver { font-family: var(--mono); font-size: 0.8rem; color: var(--muted); }
  .header-right { display: flex; align-items: center; gap: 8px; }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 999px;
    font-size: 0.8rem;
    font-weight: 600;
  }
  .pill.ok { background: var(--ok-bg); color: var(--ok-fg); }
  .pill.warn { background: var(--warn-bg); color: var(--warn-fg); }
  .pill.fail { background: var(--fail-bg); color: var(--fail-fg); }
  nav.tabs {
    display: flex;
    gap: 6px;
    margin: 18px 0 20px;
    border-bottom: 1px solid var(--border);
    padding-bottom: 8px;
    overflow-x: auto;
  }
  nav.tabs button {
    background: transparent;
    border: 1px solid transparent;
    color: var(--muted);
    padding: 8px 14px;
    border-radius: 8px;
    font: inherit;
    font-weight: 600;
    font-size: 0.9rem;
    cursor: pointer;
  }
  nav.tabs button.active {
    background: var(--surface);
    color: var(--text);
    border-color: var(--border);
  }
  .panel { display: none; }
  .panel.active { display: block; }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px 20px;
    margin-bottom: 16px;
  }
  .card h2 { margin: 0 0 6px; font-size: 1.05rem; }
  .card p.sub { margin: 0 0 14px; color: var(--muted); font-size: 0.9rem; }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
  .mode-card {
    border: 2px solid var(--border);
    border-radius: 10px;
    padding: 14px;
    cursor: pointer;
    background: var(--surface);
    text-align: left;
    color: inherit;
    font: inherit;
  }
  .mode-card.selected { border-color: var(--accent); background: var(--surface-2); }
  .mode-card strong { display: block; margin-bottom: 4px; }
  .mode-card span { font-size: 0.85rem; color: var(--muted); }
  label.field { display: block; margin-bottom: 12px; }
  label.field .lbl { display: block; font-size: 0.85rem; font-weight: 600; margin-bottom: 4px; }
  label.field .hint { display: block; font-size: 0.8rem; color: var(--muted); margin-top: 3px; }
  input[type="text"], input[type="number"], select, textarea {
    width: 100%;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg);
    color: var(--text);
    font: inherit;
    font-size: 0.92rem;
  }
  textarea { font-family: var(--mono); font-size: 0.84rem; min-height: 76px; resize: vertical; }
  .check-row { display: flex; align-items: center; gap: 8px; margin: 10px 0; font-size: 0.9rem; }
  .btn-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
  button.btn {
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    padding: 8px 14px;
    border-radius: 8px;
    font: inherit;
    font-size: 0.88rem;
    font-weight: 600;
    cursor: pointer;
  }
  button.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.btn.primary:hover { background: var(--accent-hover); }
  button.btn.danger { background: var(--fail-bg); border-color: var(--fail-bg); color: var(--fail-fg); }
  button.btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .code-block {
    position: relative;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    font-family: var(--mono);
    font-size: 0.82rem;
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-all;
    margin: 8px 0;
  }
  .copy-btn {
    position: absolute;
    top: 6px;
    right: 6px;
    padding: 3px 8px;
    font-size: 0.75rem;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    cursor: pointer;
  }
  .doctor-list { list-style: none; padding: 0; margin: 0; }
  .doctor-list li {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 0;
    border-bottom: 1px solid var(--border);
    font-size: 0.9rem;
  }
  .doctor-list li:last-child { border-bottom: none; }
  .msg {
    padding: 10px 12px;
    border-radius: 8px;
    font-size: 0.88rem;
    margin-top: 10px;
  }
  .msg.ok { background: var(--ok-bg); color: var(--ok-fg); }
  .msg.warn { background: var(--warn-bg); color: var(--warn-fg); }
  .msg.fail { background: var(--fail-bg); color: var(--fail-fg); }
  .logs {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px;
    font-family: var(--mono);
    font-size: 0.78rem;
    max-height: 280px;
    overflow: auto;
    white-space: pre;
  }
  table.tok { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
  table.tok th, table.tok td { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--border); }
  .mono { font-family: var(--mono); }
  .muted { color: var(--muted); font-size: 0.85rem; }
  .hidden { display: none !important; }
</style>
</head>
<body>
<div class="shell">
  <header>
    <div class="brand">
      <h1>agyhub</h1>
      <span class="ver" id="hdr-ver">loading…</span>
      <span class="pill warn" id="hdr-status">checking…</span>
    </div>
    <div class="header-right">
      <button class="btn" id="btn-refresh">Refresh</button>
      <button class="btn" id="btn-shutdown" title="Stop this local setup UI server">Close UI Server</button>
    </div>
  </header>

  <nav class="tabs" role="tablist">
    <button data-tab="setup" role="tab">Setup Wizard</button>
    <button data-tab="status" role="tab">Status &amp; Doctor</button>
    <button data-tab="settings" role="tab">Settings</button>
    <button data-tab="tokens" role="tab">Tokens &amp; Security</button>
  </nav>

  <!-- SETUP TAB -->
  <section class="panel" id="tab-setup">
    <div class="card">
      <h2>1. Environment Checks</h2>
      <p class="sub">Localhost-only setup wizard. Terminal fallback is always available via <span class="mono">agyhub setup --cli</span>.</p>
      <ul class="doctor-list" id="setup-env-list"></ul>
    </div>

    <div class="card">
      <h2>2. Choose Setup Mode</h2>
      <div class="grid-2" style="margin-bottom:14px;">
        <button type="button" class="mode-card selected" id="mode-cloudflare">
          <strong>Gemini Web / Mobile (HTTPS)</strong>
          <span>Free Cloudflare Tunnel + Cloudflare Access MFA on <span class="mono">/authorize</span>.</span>
        </button>
        <button type="button" class="mode-card" id="mode-local">
          <strong>Local / CLI Bearer-Token Mode</strong>
          <span>Loopback <span class="mono">127.0.0.1</span> only — no domain or Cloudflare Tunnel required.</span>
        </button>
      </div>

      <div id="cf-fields">
        <label class="field">
          <span class="lbl">Public HTTPS Base URL</span>
          <input type="text" id="setup-public-url" placeholder="https://agy.yourdomain.com" />
          <span class="hint">The hostname routed through Cloudflare Tunnel (without trailing /mcp).</span>
        </label>
        <div class="grid-2">
          <label class="field">
            <span class="lbl">Cloudflare Access Team Subdomain (optional now)</span>
            <input type="text" id="setup-cf-team" placeholder="myteam" />
            <span class="hint" id="setup-cf-team-hint">Subdomain before .cloudflareaccess.com</span>
          </label>
          <label class="field">
            <span class="lbl">Cloudflare Access 64-char Hex AUD Tag (optional now)</span>
            <input type="text" id="setup-cf-aud" placeholder="64-character hex AUD tag" />
            <span class="hint" id="setup-cf-aud-hint">Zero Trust &rarr; Access controls &rarr; Applications &rarr; Additional settings &rarr; AUD tag</span>
          </label>
        </div>
      </div>

      <label class="field" style="max-width:220px;">
        <span class="lbl">Localhost Port</span>
        <input type="number" id="setup-port" min="1" max="65535" value="9122" />
      </label>

      <label class="check-row" id="setup-systemd-wrap">
        <input type="checkbox" id="setup-install-service" checked />
        <span>Install &amp; start <span class="mono">systemd --user</span> background service after saving</span>
      </label>

      <div class="btn-row">
        <button class="btn primary" id="btn-run-setup">Save Configuration</button>
      </div>
      <div id="setup-feedback"></div>
    </div>

    <div class="card hidden" id="setup-next-card">
      <h2>3. Next Steps</h2>
      <div id="setup-next-body"></div>
    </div>
  </section>

  <!-- STATUS & DOCTOR TAB -->
  <section class="panel" id="tab-status">
    <div class="card">
      <h2>Bridge Health &amp; Service Controls</h2>
      <p class="sub" id="status-endpoints"></p>
      <div class="btn-row">
        <button class="btn primary" data-svc="start">Start</button>
        <button class="btn" data-svc="restart">Restart</button>
        <button class="btn danger" data-svc="stop">Stop</button>
        <button class="btn" data-svc="install">Install / Refresh Unit</button>
      </div>
      <div id="service-feedback"></div>
    </div>

    <div class="card">
      <h2>Doctor Diagnostics</h2>
      <ul class="doctor-list" id="doctor-list"></ul>
    </div>

    <div class="card">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
        <h2 style="margin:0;">Recent Service Logs</h2>
        <button class="btn" id="btn-refresh-logs">Reload Logs</button>
      </div>
      <div class="logs" id="logs-box">Click "Reload Logs" to view journalctl output.</div>
    </div>
  </section>

  <!-- SETTINGS TAB -->
  <section class="panel" id="tab-settings">
    <div class="card">
      <h2>Bridge Settings</h2>
      <p class="sub">All values are validated with the same rules as <span class="mono">agyhub config set</span>.</p>
      <div id="settings-form"></div>
      <label class="check-row">
        <input type="checkbox" id="settings-restart" checked />
        <span>Restart background service after saving (if active)</span>
      </label>
      <div class="btn-row">
        <button class="btn primary" id="btn-save-settings">Save Settings</button>
      </div>
      <div id="settings-feedback"></div>
    </div>
  </section>

  <!-- TOKENS TAB -->
  <section class="panel" id="tab-tokens">
    <div class="card">
      <h2>Mint Static Bearer Token</h2>
      <p class="sub">For local scripts or CLI clients. Tokens are shown once and stored hashed.</p>
      <div style="display:flex;gap:8px;max-width:460px;">
        <input type="text" id="token-label" placeholder="label (e.g. local-cli)" />
        <button class="btn primary" id="btn-create-token" style="white-space:nowrap;">Create Token</button>
      </div>
      <div id="token-created-box"></div>
    </div>

    <div class="card">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
        <h2 style="margin:0;">Active Static Bearer Tokens</h2>
        <button class="btn danger" id="btn-revoke-all">Revoke All Tokens &amp; OAuth</button>
      </div>
      <div id="tokens-table-wrap"></div>
    </div>
  </section>
</div>

<script>
(function () {
  const params = new URLSearchParams(window.location.search);
  const TOKEN = params.get("token") || "";
  if (TOKEN && window.history && window.history.replaceState) {
    params.delete("token");
    const clean = window.location.pathname + (params.toString() ? "?" + params.toString() : "");
    window.history.replaceState({}, "", clean);
  }

  let state = null;
  let setupMode = "cloudflare";
  const initialTab = ${JSON.stringify(initialTab)};

  async function api(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: {
        "X-Agyhub-Token": TOKEN,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || ("HTTP " + res.status));
    }
    return data;
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function codeBlock(text) {
    const id = "cb_" + Math.random().toString(36).slice(2, 9);
    return '<div class="code-block"><button type="button" class="copy-btn" data-copy="' + id + '">Copy</button><code id="' + id + '">' + esc(text) + "</code></div>";
  }

  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-copy]");
    if (!btn) return;
    const el = document.getElementById(btn.getAttribute("data-copy"));
    if (!el) return;
    navigator.clipboard.writeText(el.textContent || "").then(() => {
      const orig = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => { btn.textContent = orig; }, 1200);
    });
  });

  function switchTab(tab) {
    document.querySelectorAll("nav.tabs button").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-tab") === tab);
    });
    document.querySelectorAll("section.panel").forEach((p) => {
      p.classList.toggle("active", p.id === "tab-" + tab);
    });
    if (tab === "status") {
      void loadLogs();
    }
  }

  document.querySelectorAll("nav.tabs button").forEach((b) => {
    b.addEventListener("click", () => switchTab(b.getAttribute("data-tab")));
  });

  function setSetupMode(mode) {
    setupMode = mode;
    document.getElementById("mode-cloudflare").classList.toggle("selected", mode === "cloudflare");
    document.getElementById("mode-local").classList.toggle("selected", mode === "local");
    document.getElementById("cf-fields").classList.toggle("hidden", mode !== "cloudflare");
  }
  document.getElementById("mode-cloudflare").addEventListener("click", () => setSetupMode("cloudflare"));
  document.getElementById("mode-local").addEventListener("click", () => setSetupMode("local"));

  function renderDoctorItems(targetId, items) {
    const ul = document.getElementById(targetId);
    ul.innerHTML = items.map((c) => {
      const cls = c.status === "ok" ? "ok" : c.status === "warn" ? "warn" : "fail";
      const badge = c.status === "ok" ? "OK" : c.status === "warn" ? "WARN" : "FAIL";
      return '<li><div><strong>' + esc(c.label) + '</strong> <span class="muted">' + esc(c.detail) + '</span></div><span class="pill ' + cls + '">' + badge + '</span></li>';
    }).join("");
  }

  function renderSettingsForm() {
    if (!state) return;
    const groups = ["Antigravity", "Desktop", "Network & Auth"];
    const container = document.getElementById("settings-form");
    let html = "";
    for (const grp of groups) {
      html += '<h3 style="margin:14px 0 8px;font-size:0.95rem;color:var(--muted);">' + esc(grp) + "</h3>";
      for (const key of state.settingKeys) {
        const meta = state.settingMeta[key];
        if (!meta || meta.group !== grp) continue;
        const val = state.config[key];
        if (typeof val === "boolean") {
          html += '<label class="check-row"><input type="checkbox" data-setting="' + esc(key) + '"' + (val ? " checked" : "") + ' /><span><strong>' + esc(meta.label) + '</strong> — <span class="muted">' + esc(meta.description) + "</span></span></label>";
        } else if (key === "agyMaxMode") {
          html += '<label class="field"><span class="lbl">' + esc(meta.label) + '</span><select data-setting="' + esc(key) + '"><option value="plan"' + (val === "plan" ? " selected" : "") + '>plan</option><option value="accept-edits"' + (val === "accept-edits" ? " selected" : "") + '>accept-edits</option></select><span class="hint">' + esc(meta.description) + "</span></label>";
        } else if (key === "sessionScope") {
          html += '<label class="field"><span class="lbl">' + esc(meta.label) + '</span><select data-setting="' + esc(key) + '"><option value="allowed_roots"' + (val === "allowed_roots" ? " selected" : "") + '>allowed_roots</option><option value="bridge_only"' + (val === "bridge_only" ? " selected" : "") + '>bridge_only</option><option value="all"' + (val === "all" ? " selected" : "") + '>all</option></select><span class="hint">' + esc(meta.description) + "</span></label>";
        } else if (Array.isArray(val)) {
          html += '<label class="field"><span class="lbl">' + esc(meta.label) + '</span><textarea data-setting="' + esc(key) + '" data-array="1">' + esc(val.join("\\n")) + '</textarea><span class="hint">' + esc(meta.description) + " (one entry per line)</span></label>";
        } else {
          html += '<label class="field"><span class="lbl">' + esc(meta.label) + '</span><input type="text" data-setting="' + esc(key) + '" value="' + esc(val) + '" /><span class="hint">' + esc(meta.description) + "</span></label>";
        }
      }
    }
    container.innerHTML = html;
  }

  function renderTokens() {
    const wrap = document.getElementById("tokens-table-wrap");
    if (!state || !state.tokens.length) {
      wrap.innerHTML = '<p class="muted">No static Bearer tokens configured.</p>';
      return;
    }
    wrap.innerHTML = '<table class="tok"><thead><tr><th>ID</th><th>Label</th><th>Created</th><th></th></tr></thead><tbody>' +
      state.tokens.map((t) =>
        '<tr><td class="mono">' + esc(t.id) + "</td><td>" + esc(t.label) + '</td><td class="muted">' + esc(t.createdAt) + '</td><td><button class="btn danger" data-revoke="' + esc(t.id) + '">Revoke</button></td></tr>'
      ).join("") +
      "</tbody></table>";
  }

  document.getElementById("tokens-table-wrap").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-revoke]");
    if (!btn) return;
    const id = btn.getAttribute("data-revoke");
    btn.disabled = true;
    try {
      const res = await api("DELETE", "/api/tokens/" + encodeURIComponent(id));
      state.tokens = res.tokens;
      renderTokens();
    } catch (err) {
      alert(err.message);
    }
  });

  function renderState() {
    if (!state) return;
    document.getElementById("hdr-ver").textContent = "v" + state.version + (state.sha ? " (" + state.sha + ")" : "");
    const pill = document.getElementById("hdr-status");
    pill.textContent = state.env.localHealthy ? "● running" : "○ stopped";
    pill.className = "pill " + (state.env.localHealthy ? "ok" : "fail");

    renderDoctorItems("setup-env-list", state.doctor.slice(0, 5));
    renderDoctorItems("doctor-list", state.doctor);

    document.getElementById("status-endpoints").innerHTML =
      'Local: <span class="mono">http://' + esc(state.config.host) + ":" + esc(state.config.port) + '/mcp</span> &middot; Public: <span class="mono">' + esc(state.config.publicBaseUrl) + "/mcp</span>";

    const urlInput = document.getElementById("setup-public-url");
    if (!urlInput.value) {
      urlInput.value = state.config.publicBaseUrl.startsWith("https://") ? state.config.publicBaseUrl : "https://agy.yourdomain.com";
    }
    const teamInput = document.getElementById("setup-cf-team");
    if (!teamInput.value && state.config.cfAccessTeam) teamInput.value = state.config.cfAccessTeam;
    const audInput = document.getElementById("setup-cf-aud");
    if (!audInput.value && state.config.cfAccessAud) audInput.value = state.config.cfAccessAud;
    document.getElementById("setup-port").value = String(state.config.port);
    document.getElementById("setup-systemd-wrap").classList.toggle("hidden", !state.env.systemdUserActive);

    renderSettingsForm();
    renderTokens();
  }

  async function refreshState() {
    try {
      state = await api("GET", "/api/state");
      renderState();
    } catch (err) {
      document.getElementById("hdr-status").textContent = "error";
      document.getElementById("hdr-status").className = "pill fail";
    }
  }

  async function loadLogs() {
    const box = document.getElementById("logs-box");
    box.textContent = "Loading logs…";
    try {
      const res = await api("GET", "/api/logs");
      box.textContent = res.ok ? (res.lines.join("\\n") || "(no log entries)") : (res.error || "Unable to read logs");
    } catch (err) {
      box.textContent = err.message;
    }
  }

  document.getElementById("btn-refresh").addEventListener("click", () => void refreshState());
  document.getElementById("btn-refresh-logs").addEventListener("click", () => void loadLogs());

  document.getElementById("btn-run-setup").addEventListener("click", async () => {
    const fb = document.getElementById("setup-feedback");
    fb.innerHTML = "";
    try {
      const payload = {
        mode: setupMode,
        publicBaseUrl: document.getElementById("setup-public-url").value.trim(),
        cfAccessTeam: document.getElementById("setup-cf-team").value.trim(),
        cfAccessAud: document.getElementById("setup-cf-aud").value.trim(),
        port: Number(document.getElementById("setup-port").value),
        installAndStartService: state?.env.systemdUserActive && document.getElementById("setup-install-service").checked,
      };
      const res = await api("POST", "/api/setup", payload);
      let msgs = '<div class="msg ok">Configuration saved to <span class="mono">' + esc(res.configFile) + "</span>" +
        (res.serviceStarted ? (res.localHealthy ? " — systemd service started and healthy." : " — systemd service started.") : "") + "</div>";
      if (res.warnings && res.warnings.length) {
        msgs += '<div class="msg warn">' + res.warnings.map(esc).join("<br/>") + "</div>";
      }
      fb.innerHTML = msgs;

      const card = document.getElementById("setup-next-card");
      const body = document.getElementById("setup-next-body");
      card.classList.remove("hidden");

      const ns = res.nextSteps;
      let html = "";
      if (ns.mode === "local") {
        if (res.bearerToken) {
          html += "<p><strong>Local Bearer Token (shown once — save it safely):</strong></p>" + codeBlock(res.bearerToken);
        }
        html += "<p><strong>MCP Endpoint:</strong></p>" + codeBlock(ns.mcpUrl);
        html += "<p class=\\"muted\\">Header: <span class=\\"mono\\">Authorization: Bearer &lt;token&gt;</span></p>";
      } else {
        html += "<p><strong>1. Route DNS on your Cloudflare Tunnel:</strong></p>" + codeBlock(ns.dnsCommand);
        if (ns.cfMode === "token") {
          html += "<p><strong>2. Dashboard-managed (--token) tunnel routes:</strong> In Cloudflare Dashboard &rarr; Networking &rarr; Tunnels &rarr; Routes, add:<br/>" +
            "&bull; <span class=\\"mono\\">" + esc(ns.host) + "/authorize</span> &rarr; <span class=\\"mono\\">http://127.0.0.1:" + esc(res.port) + "</span> (Protect with Access: ON)<br/>" +
            "&bull; <span class=\\"mono\\">" + esc(ns.host) + "</span> (blank path) &rarr; <span class=\\"mono\\">http://127.0.0.1:" + esc(res.port) + "</span> (Protect with Access: OFF)</p>";
        } else {
          html += "<p><strong>2. Add ingress rules to <span class=\\"mono\\">" + esc(ns.cfConfigPath || "~/.cloudflared/config.yml") + "</span> (before <span class=\\"mono\\">http_status:404</span>):</strong></p>" +
            codeBlock(ns.ingressYaml) +
            codeBlock(ns.validateCommand + "\\n" + ns.testRuleCommand);
        }
        html += "<p><strong>3. Add Custom App in Gemini (Settings &rarr; Connected Apps):</strong></p>" + codeBlock(ns.mcpUrl);
      }
      body.innerHTML = html;
      await refreshState();
    } catch (err) {
      fb.innerHTML = '<div class="msg fail">' + esc(err.message) + "</div>";
    }
  });

  document.querySelectorAll("[data-svc]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const action = btn.getAttribute("data-svc");
      const fb = document.getElementById("service-feedback");
      fb.innerHTML = '<div class="msg warn">Running ' + esc(action) + "…</div>";
      try {
        const res = await api("POST", "/api/service", { action });
        fb.innerHTML = '<div class="msg ' + (res.ok ? "ok" : "fail") + '">' + esc(res.message || (res.ok ? "Done." : "Failed.")) + "</div>";
        await refreshState();
        void loadLogs();
      } catch (err) {
        fb.innerHTML = '<div class="msg fail">' + esc(err.message) + "</div>";
      }
    });
  });

  document.getElementById("btn-save-settings").addEventListener("click", async () => {
    const fb = document.getElementById("settings-feedback");
    fb.innerHTML = "";
    const updates = {};
    document.querySelectorAll("#settings-form [data-setting]").forEach((el) => {
      const key = el.getAttribute("data-setting");
      if (el.type === "checkbox") {
        updates[key] = el.checked ? "true" : "false";
      } else if (el.getAttribute("data-array") === "1") {
        const lines = el.value.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
        updates[key] = JSON.stringify(lines);
      } else {
        updates[key] = el.value;
      }
    });
    try {
      const res = await api("POST", "/api/settings", {
        updates,
        restart: document.getElementById("settings-restart").checked,
      });
      let html = '<div class="msg ok">Settings saved' + (res.restarted ? " and service restarted." : ".") + "</div>";
      if (res.warnings && res.warnings.length) {
        html += '<div class="msg warn">' + res.warnings.map(esc).join("<br/>") + "</div>";
      }
      fb.innerHTML = html;
      await refreshState();
    } catch (err) {
      fb.innerHTML = '<div class="msg fail">' + esc(err.message) + "</div>";
    }
  });

  document.getElementById("btn-create-token").addEventListener("click", async () => {
    const label = document.getElementById("token-label").value.trim() || "webui";
    const box = document.getElementById("token-created-box");
    try {
      const res = await api("POST", "/api/tokens", { label });
      document.getElementById("token-label").value = "";
      box.innerHTML = '<div class="msg ok">Token created (shown once):</div>' + codeBlock(res.token);
      state.tokens = res.tokens;
      renderTokens();
    } catch (err) {
      box.innerHTML = '<div class="msg fail">' + esc(err.message) + "</div>";
    }
  });

  document.getElementById("btn-revoke-all").addEventListener("click", async () => {
    if (!confirm("Revoke ALL static Bearer tokens and OAuth refresh/access tokens?")) return;
    try {
      await api("POST", "/api/tokens/revoke-all");
      state.tokens = [];
      renderTokens();
      document.getElementById("token-created-box").innerHTML = '<div class="msg ok">All tokens revoked.</div>';
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("btn-shutdown").addEventListener("click", async () => {
    try {
      await api("POST", "/api/shutdown");
      document.body.innerHTML = '<div class="shell"><div class="card"><h2>agyhub Web UI stopped</h2><p class="muted">You can close this browser tab. Run <span class="mono">agyhub ui</span> or <span class="mono">agyhub setup</span> anytime to reopen it.</p></div></div>';
    } catch (err) {
      alert(err.message);
    }
  });

  switchTab(initialTab);
  void refreshState();
})();
</script>
</body>
</html>`;
}

export async function startWebUiServer(
  rawDeps: WebUiDeps,
  opts?: { port?: number },
): Promise<WebUiServerHandle> {
  const token = rawDeps.sessionToken ?? crypto.randomBytes(32).toString("hex");
  const initialTab: WebUiTab = rawDeps.initialTab ?? "setup";

  const deps = {
    config: rawDeps.config,
    auth: rawDeps.auth,
    versionInfo: rawDeps.versionInfo,
    hasBinary: rawDeps.hasBinary ?? defaultHasBinary,
    probeBwrap: rawDeps.probeBwrap ?? probeBwrap,
    detectCloudflaredEnvironment: rawDeps.detectCloudflaredEnvironment ?? detectCloudflaredEnvironment,
    isSystemdUserActive: rawDeps.isSystemdUserActive ?? (() => false),
    isServiceActive: rawDeps.isServiceActive ?? (() => false),
    installService: rawDeps.installService,
    enableService: rawDeps.enableService,
    controlService: rawDeps.controlService,
    readLogs: rawDeps.readLogs,
    checkHealthz:
      rawDeps.checkHealthz ??
      (async (url: string) => {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 3000);
          const res = await fetch(url, { signal: controller.signal });
          clearTimeout(timer);
          return res.ok;
        } catch {
          return false;
        }
      }),
    onShutdown: rawDeps.onShutdown,
  };

  const htmlPage = renderHtml(initialTab);

  const server = http.createServer(async (req, res) => {
    const hostHeader = req.headers.host ?? "";
    if (!LOCAL_HOST_RE.test(hostHeader)) {
      sendJson(res, 403, { error: "Forbidden host header" });
      return;
    }
    const origin = req.headers.origin;
    if (origin && !LOCAL_ORIGIN_RE.test(origin)) {
      sendJson(res, 403, { error: "Forbidden cross-origin request" });
      return;
    }

    const url = new URL(req.url ?? "/", `http://${hostHeader}`);
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
        "Content-Length": Buffer.byteLength(htmlPage),
      });
      res.end(htmlPage);
      return;
    }

    if (pathname.startsWith("/api/")) {
      const provided = String(req.headers["x-agyhub-token"] ?? "");
      if (!provided || !safeTokenEqual(provided, token)) {
        sendJson(res, 401, { error: "Missing or invalid session token" });
        return;
      }

      try {
        if (method === "GET" && pathname === "/api/state") {
          const state = await collectDiagnostics(deps);
          sendJson(res, 200, state);
          return;
        }

        if (method === "GET" && pathname === "/api/logs") {
          if (!deps.readLogs) {
            sendJson(res, 200, { ok: false, lines: [], error: "Log viewer unavailable in this environment." });
            return;
          }
          sendJson(res, 200, deps.readLogs(80));
          return;
        }

        if (method === "POST" && pathname === "/api/setup") {
          const body = await readJsonBody(req);
          const mode = body.mode === "local" ? "local" : "cloudflare";
          const warnings: string[] = [];

          if (body.port !== undefined) {
            const p = Number(body.port);
            if (!Number.isInteger(p) || p < 1 || p > 65535) {
              sendJson(res, 400, { error: "Port must be an integer between 1 and 65535." });
              return;
            }
            deps.config.port = p;
          }

          let bearerToken: string | undefined;
          if (mode === "local") {
            deps.config.publicBaseUrl = `http://127.0.0.1:${deps.config.port}`;
            saveConfig(deps.config);
            bearerToken = deps.auth.createBearerToken("setup-webui");
          } else {
            const rawUrl = String(body.publicBaseUrl ?? "").trim().replace(/\/+$/, "");
            let parsed: URL;
            try {
              parsed = new URL(rawUrl);
            } catch {
              sendJson(res, 400, { error: `Invalid publicBaseUrl: "${rawUrl}"` });
              return;
            }
            if (parsed.protocol !== "https:") {
              sendJson(res, 400, { error: "Public URL for Cloudflare mode must start with https://" });
              return;
            }
            deps.config.publicBaseUrl = rawUrl;

            const rawTeam = String(body.cfAccessTeam ?? "").trim();
            if (rawTeam) {
              const norm = normalizeCfTeam(rawTeam);
              deps.config.cfAccessTeam = norm.team;
              if (norm.changed) {
                warnings.push(`Normalized Cloudflare team to subdomain "${norm.team}".`);
              }
            } else {
              deps.config.cfAccessTeam = "";
            }

            const rawAud = String(body.cfAccessAud ?? "").trim();
            if (rawAud) {
              const audCheck = validateCfAud(rawAud);
              if (!audCheck.valid && audCheck.warning) {
                warnings.push(audCheck.warning);
              }
              deps.config.cfAccessAud = rawAud;
            } else {
              deps.config.cfAccessAud = "";
            }
            saveConfig(deps.config);
          }

          let serviceInstalled = false;
          let serviceStarted = false;
          if (body.installAndStartService === true && deps.isSystemdUserActive()) {
            if (deps.installService) {
              deps.installService();
              serviceInstalled = true;
            }
            if (deps.enableService) {
              serviceStarted = deps.enableService();
            }
          }

          const localHealthy = await deps.checkHealthz(`http://127.0.0.1:${deps.config.port}/healthz`);
          const cfEnv = deps.hasBinary("cloudflared")
            ? deps.detectCloudflaredEnvironment()
            : { mode: "none" as const, existingTunnels: [] };

          sendJson(res, 200, {
            ok: true,
            configFile: path.join(deps.config.configDir, "config.json"),
            port: deps.config.port,
            warnings,
            serviceInstalled,
            serviceStarted,
            localHealthy,
            bearerToken,
            nextSteps: buildSetupNextSteps({
              mode,
              config: deps.config,
              cfEnv,
              serviceStarted,
            }),
          });
          return;
        }

        if (method === "POST" && pathname === "/api/settings") {
          const body = await readJsonBody(req);
          const updates = body.updates;
          if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
            sendJson(res, 400, { error: "Missing updates object" });
            return;
          }
          // Validate against a shallow clone first so partial invalid batches do not corrupt config
          const staged: BridgeConfig = {
            ...deps.config,
            allowedRoots: [...deps.config.allowedRoots],
            allowedRedirectUris: [...deps.config.allowedRedirectUris],
          };
          const warnings: string[] = [];
          for (const [key, rawVal] of Object.entries(updates as Record<string, unknown>)) {
            const strVal = Array.isArray(rawVal) ? JSON.stringify(rawVal) : String(rawVal ?? "");
            const resUpdate = applySettingValue(staged, key, strVal, { durationBareUnit: "ms" });
            if (!resUpdate.ok) {
              sendJson(res, 400, { error: `${key}: ${resUpdate.error}` });
              return;
            }
            if (resUpdate.warning) warnings.push(`${key}: ${resUpdate.warning}`);
            if (resUpdate.note) warnings.push(`${key}: ${resUpdate.note}`);
          }

          Object.assign(deps.config, staged);
          saveConfig(deps.config);

          let restarted = false;
          if (body.restart === true && deps.isServiceActive() && deps.controlService) {
            restarted = deps.controlService("restart").ok;
          }
          sendJson(res, 200, { ok: true, warnings, restarted });
          return;
        }

        if (method === "POST" && pathname === "/api/service") {
          const body = await readJsonBody(req);
          const action = String(body.action ?? "");
          if (action === "install") {
            if (!deps.installService) {
              sendJson(res, 400, { error: "Service installation unavailable." });
              return;
            }
            const resInstall = deps.installService();
            sendJson(res, 200, { ok: true, message: `Installed unit at ${resInstall.unitPath}` });
            return;
          }
          if (action === "start" || action === "stop" || action === "restart") {
            if (!deps.controlService) {
              sendJson(res, 400, { error: "systemd --user control unavailable." });
              return;
            }
            const ctrl = deps.controlService(action);
            sendJson(res, ctrl.ok ? 200 : 500, {
              ok: ctrl.ok,
              message: ctrl.ok ? `Service ${action} succeeded.` : (ctrl.error ?? `Service ${action} failed.`),
            });
            return;
          }
          sendJson(res, 400, { error: `Unknown service action: ${action}` });
          return;
        }

        if (method === "POST" && pathname === "/api/tokens") {
          const body = await readJsonBody(req);
          const label = String(body.label ?? "webui").trim() || "webui";
          const minted = deps.auth.createBearerToken(label);
          sendJson(res, 200, { ok: true, token: minted, tokens: deps.auth.listTokens() });
          return;
        }

        if (method === "POST" && pathname === "/api/tokens/revoke-all") {
          deps.auth.revokeAll();
          sendJson(res, 200, { ok: true, tokens: [] });
          return;
        }

        if (method === "DELETE" && pathname.startsWith("/api/tokens/")) {
          const idOrLabel = decodeURIComponent(pathname.slice("/api/tokens/".length));
          const removed = deps.auth.revokeToken(idOrLabel);
          if (!removed) {
            sendJson(res, 404, { error: `No token found matching "${idOrLabel}"` });
            return;
          }
          sendJson(res, 200, { ok: true, tokens: deps.auth.listTokens() });
          return;
        }

        if (method === "POST" && pathname === "/api/shutdown") {
          sendJson(res, 200, { ok: true });
          setTimeout(() => {
            server.close();
            deps.onShutdown?.();
          }, 50).unref();
          return;
        }

        sendJson(res, 404, { error: "Not found" });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Bad request" });
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  const listenPort = opts?.port ?? 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : listenPort;
  const url = `http://127.0.0.1:${actualPort}/?token=${token}`;

  return {
    server,
    token,
    port: actualPort,
    url,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
