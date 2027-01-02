import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type CloudflaredMode = "local" | "token" | "none";

export interface NormalizedTeam {
  team: string;
  changed: boolean;
}

export interface AudValidation {
  valid: boolean;
  warning?: string;
}

export interface CloudflaredProcessInfo {
  mode: CloudflaredMode;
  configPath?: string;
}

export interface CloudflaredEnvironment extends CloudflaredProcessInfo {
  existingTunnels: string[];
}

const AUD_HEX_RE = /^[0-9a-f]{64}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeCfTeam(input: string): NormalizedTeam {
  const trimmed = input.trim();
  if (!trimmed) {
    return { team: "", changed: false };
  }
  let cleaned = trimmed.replace(/^https?:\/\//i, "");
  cleaned = cleaned.split(/[/?#]/)[0] ?? "";
  cleaned = cleaned.replace(/\.cloudflareaccess\.com$/i, "");
  cleaned = cleaned.replace(/\.+$/, "").trim();
  return {
    team: cleaned,
    changed: cleaned !== trimmed,
  };
}

export function validateCfAud(input: string): AudValidation {
  const trimmed = input.trim();
  if (!trimmed) {
    return { valid: true };
  }
  if (AUD_HEX_RE.test(trimmed)) {
    return { valid: true };
  }
  if (UUID_RE.test(trimmed)) {
    return {
      valid: false,
      warning:
        "This looks like a shorter dashed App UID from Access logs, not the 64-character hex Application Audience (AUD) Tag. Find the AUD tag under Zero Trust -> Access controls -> Applications -> [your app] -> Additional settings -> AUD tag.",
    };
  }
  return {
    valid: false,
    warning:
      "Expected a 64-character hexadecimal Application Audience (AUD) Tag (no dashes). Check Zero Trust -> Access controls -> Applications -> [your app] -> Additional settings -> AUD tag.",
  };
}

export function parseCloudflaredProcessArgs(psOutput: string): CloudflaredProcessInfo {
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !/\bcloudflared\b/.test(line)) continue;
    if (/\bgrep\b/.test(line)) continue;

    if (/(?:^|\s)--token(?:=|\s+)\S+/.test(line)) {
      return { mode: "token" };
    }

    const eqMatch = line.match(/(?:^|\s)--config=(\S+)/);
    if (eqMatch) {
      return { mode: "local", configPath: eqMatch[1] };
    }
    const spMatch = line.match(/(?:^|\s)--config\s+(\S+)/);
    if (spMatch) {
      return { mode: "local", configPath: spMatch[1] };
    }
    if (/\btunnel\b.*\brun\b/.test(line)) {
      return { mode: "local" };
    }
  }
  return { mode: "none" };
}

export function parseTunnelListOutput(output: string): string[] {
  const names: string[] = [];
  const lineRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s+(\S+)/i;
  for (const rawLine of output.split(/\r?\n/)) {
    const match = rawLine.trim().match(lineRe);
    if (match?.[1]) {
      names.push(match[1]);
    }
  }
  return names;
}

export function detectCloudflaredEnvironment(): CloudflaredEnvironment {
  let info: CloudflaredProcessInfo = { mode: "none" };
  try {
    const ps = spawnSync("ps", ["-eo", "args"], { encoding: "utf8", timeout: 3000 });
    if (ps.status === 0 && ps.stdout) {
      info = parseCloudflaredProcessArgs(ps.stdout);
    }
  } catch {
    // ignore process inspection errors
  }

  if (info.mode === "none" || (info.mode === "local" && !info.configPath)) {
    const candidates = [
      path.join(os.homedir(), ".cloudflared", "config.yml"),
      path.join(os.homedir(), ".cloudflared", "config.yaml"),
      "/etc/cloudflared/config.yml",
      "/etc/cloudflared/config.yaml",
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        info = { mode: "local", configPath: candidate };
        break;
      }
    }
  }

  let existingTunnels: string[] = [];
  try {
    const list = spawnSync("cloudflared", ["tunnel", "list"], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (list.status === 0 && list.stdout) {
      existingTunnels = parseTunnelListOutput(list.stdout);
    }
  } catch {
    // cloudflared may not be installed or authenticated
  }

  return {
    ...info,
    existingTunnels,
  };
}

export function buildSystemdUnit(opts: {
  nodeBin: string;
  scriptPath: string;
  servicePath: string;
}): string {
  return `[Unit]
Description=Antigravity-CLI Bridge (agyhub)
After=network-online.target

[Service]
Type=simple
ExecStart=${opts.nodeBin} ${opts.scriptPath} start
Restart=on-failure
RestartSec=3
Environment=PATH=${opts.servicePath}
EnvironmentFile=-%h/.config/agyhub/env

[Install]
WantedBy=default.target
`;
}
