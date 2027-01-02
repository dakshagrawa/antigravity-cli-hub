#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { AgyOrchestrator } from "./agy.js";
import { AuthManager } from "./auth.js";
import { type BridgeConfig, loadOrInitConfig, saveConfig } from "./config.js";
import { probeBwrap } from "./guard.js";
import { createBridgeHttpServer } from "./server.js";
import {
  applySettingValue,
  getSettingValue,
  runSettingsMenu,
} from "./settings.js";
import {
  buildSystemdUnit,
  detectCloudflaredEnvironment,
  normalizeCfTeam,
  validateCfAud,
} from "./setup-helpers.js";
import {
  canOpenBrowser,
  openBrowserUrl,
  startWebUiServer,
  type WebUiTab,
} from "./webui.js";

const argv = process.argv.slice(2);
const cmd = argv[0];

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const wrap = (code: string, text: string): string =>
  USE_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text;
const fmt = {
  bold: (s: string) => wrap("1", s),
  dim: (s: string) => wrap("2", s),
  cyan: (s: string) => wrap("36", s),
  green: (s: string) => wrap("32", s),
  yellow: (s: string) => wrap("33", s),
  red: (s: string) => wrap("31", s),
};

const SERVICE_NAME = "agy-mcp-bridge.service";

function getPkgRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function getVersionInfo(): { version: string; sha?: string } {
  const pkgRoot = getPkgRoot();
  let version = "0.0.0";
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8")) as {
      version?: string;
    };
    if (pkg.version) version = pkg.version;
  } catch {
    // fallback
  }
  let sha: string | undefined;
  if (fs.existsSync(path.join(pkgRoot, ".git"))) {
    const res = spawnSync("git", ["-C", pkgRoot, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    });
    if (res.status === 0 && res.stdout.trim()) {
      sha = res.stdout.trim();
    }
  }
  return { version, sha };
}

function printVersion(): void {
  const { version, sha } = getVersionInfo();
  console.log(sha ? `agyhub v${version} (${sha})` : `agyhub v${version}`);
}

function printHelp(): void {
  const { version } = getVersionInfo();
  console.log(`${fmt.bold(fmt.cyan("agyhub"))} ${fmt.dim(`v${version}`)} ${fmt.dim("— Antigravity-CLI Hub (Antigravity-CLI Bridge)")}

${fmt.bold("Usage:")}
  agyhub <command> [options]

${fmt.bold("Core:")}
  ${fmt.cyan("agyhub")}                          Show live bridge status and commands
  ${fmt.cyan("agyhub setup")} [--cli]            Guided setup (opens local Web UI, falls back to CLI)
  ${fmt.cyan("agyhub ui")} [--no-open]           Open local Web UI (status, setup, settings, tokens)
  ${fmt.cyan("agyhub settings")} [--ui]          Interactive settings menu (or --ui for Web UI)
  ${fmt.cyan("agyhub status")}                   Check bridge health and systemd service
  ${fmt.cyan("agyhub doctor")}                   Run environment, config, and endpoint checks

${fmt.bold("Service:")}
  ${fmt.cyan("agyhub start")}                    Run MCP server in foreground (127.0.0.1 only)
  ${fmt.cyan("agyhub stop")}                     Stop the background systemd service
  ${fmt.cyan("agyhub restart")}                  Restart the background systemd service
  ${fmt.cyan("agyhub logs")} [-f]                View or stream recent service logs
  ${fmt.cyan("agyhub install-service")}          Write systemd user unit

${fmt.bold("Auth & Config:")}
  ${fmt.cyan("agyhub config")} [get|set|edit]    Show, read, or update config values
  ${fmt.cyan("agyhub token create")} [label]     Mint a revocable Bearer token (shown once)
  ${fmt.cyan("agyhub token list")}               List active Bearer token labels and IDs
  ${fmt.cyan("agyhub token revoke")} <id|label>  Revoke a single Bearer token
  ${fmt.cyan("agyhub revoke-all")}               Revoke all Bearer, refresh, and JWT tokens
  ${fmt.cyan("agyhub init")} [options]           Non-interactive config update

${fmt.bold("Maintenance:")}
  ${fmt.cyan("agyhub update")} [--force]         Pull latest release, rebuild, and restart
  ${fmt.cyan("agyhub uninstall")} [--yes]        Stop service and remove local binary
  ${fmt.cyan("agyhub version")}, -v, --version   Show version
  ${fmt.cyan("agyhub help")}, -h, --help         Show this help message

${fmt.bold("Init options:")}
  --public-url <url>    Public HTTPS base URL (e.g. https://agy.yourdomain.com)
  --cf-team <team>      Cloudflare Access team subdomain
  --cf-aud <aud>        Cloudflare Access 64-char hex AUD tag for /authorize
  --port <port>         Localhost port (default: 9122)
  --agy-sandbox         Pass --sandbox to agy CLI invocations
  --no-agy-sandbox      Do not pass --sandbox to agy CLI invocations`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasBinary(name: string): boolean {
  const res = spawnSync("which", [name], { stdio: "ignore" });
  return res.status === 0;
}

function isSystemdUserActive(): boolean {
  const res = spawnSync("systemctl", ["--user", "is-system-running"], {
    encoding: "utf8",
  });
  const out = (res.stdout || "").trim();
  return out === "running" || out === "degraded";
}

function isServiceActive(): boolean {
  const res = spawnSync("systemctl", ["--user", "is-active", "--quiet", SERVICE_NAME]);
  return res.status === 0;
}

function installService(silent = false): { unitPath: string; ctlPath: string } {
  const scriptPath = path.resolve(fileURLToPath(import.meta.url));
  const nodeBin = process.execPath;
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const unitDir = path.join(xdgConfig, "systemd", "user");
  const unitPath = path.join(unitDir, SERVICE_NAME);
  const localBin = path.join(os.homedir(), ".local", "bin");
  const ctlPath = path.join(localBin, "agy-mcp-bridge-ctl");
  const servicePath = Array.from(
    new Set([path.dirname(nodeBin), localBin, "/usr/local/bin", "/usr/bin", "/bin"]),
  ).join(":");

  const unit = buildSystemdUnit({ nodeBin, scriptPath, servicePath });

  const ctl = `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-status}" in
  start)   exec systemctl --user start ${SERVICE_NAME} ;;
  stop)    exec systemctl --user stop ${SERVICE_NAME} ;;
  restart) exec systemctl --user restart ${SERVICE_NAME} ;;
  status)  exec systemctl --user status ${SERVICE_NAME} --no-pager ;;
  logs)    exec journalctl --user -u ${SERVICE_NAME} -n 50 --no-pager ;;
  *) echo "Usage: agy-mcp-bridge-ctl {start|stop|restart|status|logs}"; exit 1 ;;
esac
`;

  fs.mkdirSync(unitDir, { recursive: true });
  fs.writeFileSync(unitPath, unit);
  fs.mkdirSync(localBin, { recursive: true });
  fs.writeFileSync(ctlPath, ctl, { mode: 0o755 });

  if (!silent) {
    console.log(
      JSON.stringify(
        {
          unitPath,
          ctlPath,
          nextSteps: [
            "systemctl --user daemon-reload",
            `systemctl --user enable --now ${SERVICE_NAME}`,
            "agyhub status",
          ],
        },
        null,
        2,
      ),
    );
  }
  return { unitPath, ctlPath };
}

function tryEnableService(): boolean {
  const r1 = spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
  if (r1.status !== 0) return false;
  const r2 = spawnSync("systemctl", ["--user", "enable", "--now", SERVICE_NAME], {
    stdio: "inherit",
  });
  return r2.status === 0;
}

async function checkUrlHealthz(url: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

async function printStatusBanner(config: BridgeConfig, auth: AuthManager): Promise<boolean> {
  const healthy = await checkUrlHealthz(`http://127.0.0.1:${config.port}/healthz`);
  const { version, sha } = getVersionInfo();
  const verStr = sha ? `v${version} (${sha})` : `v${version}`;
  const stateLabel = healthy ? fmt.green("● running") : fmt.red("○ stopped");
  const shield = probeBwrap() ? "bwrap (secret dirs hidden)" : "allowlist (fail-closed)";
  const tokenCount = auth.listTokens().length;

  console.log(`${fmt.bold(fmt.cyan("agyhub"))} ${fmt.dim(verStr)}  ${stateLabel}`);
  console.log(`  ${fmt.dim("Local:")}   http://${config.host}:${config.port}/mcp`);
  console.log(`  ${fmt.dim("Public:")}  ${config.publicBaseUrl}/mcp`);
  console.log(`  ${fmt.dim("Shield:")}  ${shield} ${fmt.dim("|")} agySandbox=${config.agySandbox}`);
  console.log(`  ${fmt.dim("Tokens:")}  ${tokenCount} static Bearer token${tokenCount === 1 ? "" : "s"}`);
  return healthy;
}

async function runDoctor(config: BridgeConfig): Promise<void> {
  const ok = (msg: string) => console.log(`  ${fmt.green("✓")} ${msg}`);
  const warn = (msg: string) => console.log(`  ${fmt.yellow("▲")} ${msg}`);
  const fail = (msg: string) => console.log(`  ${fmt.red("✗")} ${msg}`);

  console.log(`\n${fmt.bold("agyhub doctor")}\n`);

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 20) ok(`Node.js ${process.version}`);
  else fail(`Node.js ${process.version} (>= 20 required)`);

  if (hasBinary("agy")) ok("Antigravity CLI (agy) found");
  else warn("Antigravity CLI (agy) not found (desktop tools still work)");

  if (probeBwrap()) ok("bwrap active (secret directories hidden, ~ and /tmp writable)");
  else warn("bwrap unavailable (using fail-closed command allowlist)");

  if (hasBinary("cloudflared")) {
    const cfEnv = detectCloudflaredEnvironment();
    const modeDesc =
      cfEnv.mode === "token"
        ? "dashboard-managed --token tunnel"
        : cfEnv.mode === "local"
          ? `local config${cfEnv.configPath ? ` (${cfEnv.configPath})` : ""}`
          : "no running tunnel detected";
    ok(`cloudflared installed — ${modeDesc}`);
  } else {
    warn("cloudflared not installed (only needed for Gemini Web/Mobile)");
  }

  if (isSystemdUserActive()) {
    if (isServiceActive()) ok(`systemd --user active (${SERVICE_NAME} running)`);
    else warn(`systemd --user active (${SERVICE_NAME} not running)`);
  } else {
    warn("systemd --user inactive (run foreground with: agyhub start)");
  }

  const configPath = path.join(config.configDir, "config.json");
  if (fs.existsSync(configPath)) {
    const mode = (fs.statSync(configPath).mode & 0o777).toString(8);
    if (mode === "600") ok(`Config permissions OK (${configPath}, 0600)`);
    else warn(`Config permissions are 0${mode} (recommended: chmod 600 ${configPath})`);
  } else {
    warn(`Config file missing (${configPath})`);
  }

  if (config.cfAccessTeam) {
    const norm = normalizeCfTeam(config.cfAccessTeam);
    if (norm.changed) {
      warn(`cfAccessTeam "${config.cfAccessTeam}" should be subdomain "${norm.team}"`);
    } else {
      ok(`cfAccessTeam OK (${config.cfAccessTeam})`);
    }
  }
  if (config.cfAccessAud) {
    const aud = validateCfAud(config.cfAccessAud);
    if (aud.valid) ok("cfAccessAud OK (64-char hex)");
    else warn(`cfAccessAud invalid: ${aud.warning}`);
  }

  const localOk = await checkUrlHealthz(`http://127.0.0.1:${config.port}/healthz`);
  if (localOk) ok(`Local healthz OK (http://127.0.0.1:${config.port}/healthz)`);
  else fail(`Local healthz unreachable on port ${config.port} (run: agyhub start)`);

  if (config.publicBaseUrl.startsWith("https://")) {
    const pubOk = await checkUrlHealthz(`${config.publicBaseUrl}/healthz`);
    if (pubOk) ok(`Public healthz OK (${config.publicBaseUrl}/healthz)`);
    else fail(`Public healthz unreachable (${config.publicBaseUrl}/healthz)`);
  }

  console.log("");
}

async function runSetupWizard(config: BridgeConfig, auth: AuthManager): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const agyOk = hasBinary("agy");
    const bwrapOk = probeBwrap();
    const cfOk = hasBinary("cloudflared");
    const systemdOk = isSystemdUserActive();
    const cfEnv = cfOk
      ? detectCloudflaredEnvironment()
      : { mode: "none" as const, existingTunnels: [] };

    console.log(`\n${fmt.bold(fmt.cyan("=== agyhub Setup Wizard (Antigravity-CLI Bridge) ==="))}\n`);
    console.log("Environment checks:");
    console.log(`  node          : OK (${process.version})`);
    console.log(`  agy CLI       : ${agyOk ? "OK" : "not found (desktop tools still work)"}`);
    console.log(
      `  bwrap         : ${bwrapOk ? "OK (automatic secret-dir hiding enabled)" : "unavailable (using fail-closed allowlist)"}`,
    );
    console.log(
      `  cloudflared   : ${
        !cfOk
          ? "not installed (only needed for Gemini Web/Mobile)"
          : cfEnv.mode === "token"
            ? "OK (dashboard-managed --token tunnel detected)"
            : cfEnv.mode === "local"
              ? `OK (local config tunnel detected${cfEnv.configPath ? `: ${cfEnv.configPath}` : ""})`
              : "OK (no running tunnel detected)"
      }`,
    );
    console.log(`  systemd --user: ${systemdOk ? "OK" : "inactive (run manually with: agyhub start)"}`);

    console.log("\nChoose setup mode:");
    console.log("  1) Gemini Web/Mobile over HTTPS (free Cloudflare Tunnel + Access MFA)");
    console.log("  2) Local / CLI Bearer-token mode (no domain or Cloudflare needed)");
    const modeAns = (await rl.question("\nSelect [1/2] (default 1): ")).trim() || "1";

    if (modeAns === "2") {
      config.publicBaseUrl = `http://127.0.0.1:${config.port}`;
      saveConfig(config);
      const token = auth.createBearerToken("setup-cli");
      console.log(`\nSaved config to ${path.join(config.configDir, "config.json")}`);

      let serviceStarted = false;
      if (systemdOk) {
        const startAns = (await rl.question("Install and start systemd user service now? [Y/n]: "))
          .trim()
          .toLowerCase();
        if (startAns !== "n" && startAns !== "no") {
          installService(true);
          serviceStarted = tryEnableService();
          if (serviceStarted) {
            const healthy = await checkUrlHealthz(`http://127.0.0.1:${config.port}/healthz`);
            console.log(
              healthy
                ? "Service installed, started, and healthy (manage with: agyhub status)."
                : "Service installed and started (manage with: agyhub status | logs).",
            );
          }
        }
      }

      console.log("\nLocal Bearer token (shown once — save it safely):");
      console.log(`  ${token}`);
      console.log(`\nMCP endpoint: http://127.0.0.1:${config.port}/mcp`);
      console.log("Header:       Authorization: Bearer <token>");
      if (!serviceStarted) {
        console.log("Start server: agyhub start");
      }
      console.log("");
      return;
    }

    const defaultUrl = config.publicBaseUrl.startsWith("https://")
      ? config.publicBaseUrl
      : "https://agy.yourdomain.com";
    const urlAns = (await rl.question(`\nPublic HTTPS URL (default ${defaultUrl}): `)).trim();
    const publicUrl = (urlAns || defaultUrl).replace(/\/+$/, "");

    let host = "agy.yourdomain.com";
    try {
      host = new URL(publicUrl).host;
    } catch {
      console.error(`Invalid URL: ${publicUrl}`);
      process.exit(1);
    }

    const teamAns = (
      await rl.question(
        `Cloudflare Access team subdomain, e.g. "myteam" (optional now, current: "${config.cfAccessTeam}"): `,
      )
    ).trim();
    if (teamAns) {
      const normalized = normalizeCfTeam(teamAns);
      config.cfAccessTeam = normalized.team;
      if (normalized.changed) {
        console.log(`  Normalized team name to subdomain: "${normalized.team}"`);
      }
    }

    let audAns = (
      await rl.question("Cloudflare Access 64-char hex AUD tag for /authorize (optional now): ")
    ).trim();
    if (audAns) {
      let audCheck = validateCfAud(audAns);
      if (!audCheck.valid) {
        console.warn(`  Warning: ${audCheck.warning}`);
        const retryAns = (
          await rl.question("  Re-enter 64-char hex AUD tag (or press Enter to keep as-is): ")
        ).trim();
        if (retryAns) {
          audAns = retryAns;
          audCheck = validateCfAud(audAns);
          if (!audCheck.valid) {
            console.warn(`  Warning: ${audCheck.warning}`);
          }
        }
      }
      config.cfAccessAud = audAns;
    }

    config.publicBaseUrl = publicUrl;
    saveConfig(config);
    console.log(`\nSaved config to ${path.join(config.configDir, "config.json")}`);

    let serviceStarted = false;
    if (systemdOk) {
      const startAns = (await rl.question("Install and start systemd user service now? [Y/n]: "))
        .trim()
        .toLowerCase();
      if (startAns !== "n" && startAns !== "no") {
        installService(true);
        serviceStarted = tryEnableService();
        if (serviceStarted) {
          const healthy = await checkUrlHealthz(`http://127.0.0.1:${config.port}/healthz`);
          console.log(
            healthy
              ? `Service installed, started, and verified healthy at http://127.0.0.1:${config.port}/healthz (manage with: agyhub status).`
              : "Service installed and started (check status with: agyhub status | logs).",
          );
        }
      }
    }

    const teamDisplay = config.cfAccessTeam || "<YOUR_TEAM>";
    const audDisplay = config.cfAccessAud || "<YOUR_ACCESS_AUD_TAG>";
    const suggestedTunnel = cfEnv.existingTunnels[0] ?? "<TUNNEL_NAME>";

    console.log("\n--- Next Steps ---");
    let step = 1;
    if (!serviceStarted) {
      console.log(`${step++}. Start the bridge: agyhub start (or run: agyhub install-service)`);
    }

    if (cfEnv.existingTunnels.length > 0) {
      console.log(`${step++}. Reuse an existing tunnel (${cfEnv.existingTunnels.join(", ")}):`);
      console.log(`   cloudflared tunnel route dns ${suggestedTunnel} ${host}`);
    } else {
      console.log(`${step++}. Route DNS on your tunnel: cloudflared tunnel route dns ${suggestedTunnel} ${host}`);
    }

    if (cfEnv.mode === "token") {
      console.log(`${step++}. Detected dashboard-managed (--token) cloudflared tunnel — no local config.yml needed:`);
      console.log("   In Cloudflare Dashboard -> Networking -> Tunnels -> [your tunnel] -> Routes:");
      console.log(`   a) Subdomain/Path: "${host}/authorize" -> HTTP http://127.0.0.1:${config.port}`);
      console.log(`      Set HTTP Host Header to "${host}", enable Protect with Access, AUD: ${audDisplay}`);
      console.log(`   b) Subdomain: "${host}" (blank path) -> HTTP http://127.0.0.1:${config.port}`);
      console.log(`      Set HTTP Host Header to "${host}", leave Protect with Access OFF`);
    } else if (cfEnv.mode === "local") {
      const cfgPath = cfEnv.configPath ?? "<CONFIG_PATH>";
      console.log(`${step++}. Add these ingress rules to ${cfgPath} (top-to-bottom order, BEFORE http_status:404):`);
      console.log(`
  - hostname: ${host}
    path: ^/authorize
    service: http://127.0.0.1:${config.port}
    originRequest:
      httpHostHeader: ${host}
      access:
        required: true
        teamName: ${teamDisplay}
        audTag:
          - ${audDisplay}
  - hostname: ${host}
    service: http://127.0.0.1:${config.port}
    originRequest:
      httpHostHeader: ${host}
`);
      console.log(`   Validate: cloudflared tunnel --config ${cfgPath} ingress validate`);
      console.log(`   Test:     cloudflared tunnel --config ${cfgPath} ingress rule ${publicUrl}/authorize`);
      console.log("   Restart your cloudflared service (sudo systemctl restart cloudflared or systemctl --user restart cloudflared).");
    } else {
      console.log(`${step++}. Configure your Cloudflare Tunnel (see docs/SETUP.md for both options):`);
      console.log(`   - Option A (local config.yml): route ${host} (path ^/authorize with Access AUD ${audDisplay}, then general ${host}) to http://127.0.0.1:${config.port}`);
      console.log(`   - Option B (dashboard --token): Networking -> Tunnels -> Routes -> add both routes pointing to http://127.0.0.1:${config.port}`);
    }

    if (!config.cfAccessAud) {
      console.log(
        `${step++}. In Zero Trust -> Access controls -> Applications -> Add Self-hosted app for "${host}" path "authorize", then copy the 64-char hex AUD tag from Additional settings -> AUD tag.`,
      );
    }

    console.log(`${step++}. In Gemini (gemini.google.com) -> Settings -> Connected Apps -> Add a custom app:`);
    console.log("   Name: Antigravity-CLI Bridge");
    console.log(`   URL : ${publicUrl}/mcp\n`);
  } finally {
    rl.close();
  }
}

function runUpdate(force: boolean): void {
  const pkgRoot = getPkgRoot();
  if (fs.existsSync(path.join(pkgRoot, ".git"))) {
    if (!force) {
      const status = spawnSync("git", ["-C", pkgRoot, "status", "--porcelain"], {
        encoding: "utf8",
      });
      if ((status.stdout || "").trim().length > 0) {
        console.error(
          `Working tree in ${pkgRoot} has uncommitted changes. Commit/stash them or run: agyhub update --force`,
        );
        process.exit(1);
      }
    }
    const steps: Array<[string, string[]]> = [
      ["git", ["-C", pkgRoot, "pull", "--ff-only", "origin", "main"]],
      ["npm", ["ci", "--prefix", pkgRoot]],
      ["npm", ["run", "build", "--prefix", pkgRoot]],
    ];
    for (const [bin, stepArgs] of steps) {
      const res = spawnSync(bin, stepArgs, { stdio: "inherit" });
      if (res.status !== 0) {
        console.error(`Update failed at: ${bin} ${stepArgs.join(" ")}`);
        process.exit(res.status ?? 1);
      }
    }
    const cliEntry = path.join(pkgRoot, "dist", "cli.js");
    if (fs.existsSync(cliEntry)) {
      fs.chmodSync(cliEntry, 0o755);
      const binDir = process.env.AGY_CLI_HUB_BIN_DIR || path.join(os.homedir(), ".local", "bin");
      if (fs.existsSync(binDir)) {
        const legacyAlias = path.join(binDir, "agy-cli-hub");
        try {
          fs.unlinkSync(legacyAlias);
        } catch {
          // already removed
        }
        const shortLink = path.join(binDir, "agyhub");
        try {
          fs.unlinkSync(shortLink);
        } catch {
          // does not exist yet
        }
        fs.symlinkSync(cliEntry, shortLink);
      }
    }
  } else {
    const res = spawnSync("npm", ["install", "-g", "github:dakshagrawa/antigravity-cli-hub"], {
      stdio: "inherit",
    });
    if (res.status !== 0) {
      console.error("Update failed via npm install -g.");
      process.exit(res.status ?? 1);
    }
  }

  if (isServiceActive()) {
    console.log(`Restarting ${SERVICE_NAME}...`);
    spawnSync("systemctl", ["--user", "restart", SERVICE_NAME], { stdio: "inherit" });
  }
  console.log(fmt.green("agyhub updated successfully."));
}

async function runUninstall(config: BridgeConfig, skipConfirm: boolean): Promise<void> {
  if (!skipConfirm) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ans = (
      await rl.question("Stop service and remove local agyhub binary? Config will be preserved. [y/N]: ")
    )
      .trim()
      .toLowerCase();
    rl.close();
    if (ans !== "y" && ans !== "yes") {
      console.log("Cancelled.");
      return;
    }
  }

  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const unitPath = path.join(xdgConfig, "systemd", "user", SERVICE_NAME);
  const binDir = process.env.AGY_CLI_HUB_BIN_DIR || path.join(os.homedir(), ".local", "bin");

  spawnSync("systemctl", ["--user", "disable", "--now", SERVICE_NAME], { stdio: "ignore" });
  try {
    fs.unlinkSync(unitPath);
  } catch {
    // ignore
  }
  spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });

  for (const name of ["agyhub", "agy-cli-hub", "agy-mcp-bridge-ctl"]) {
    try {
      fs.unlinkSync(path.join(binDir, name));
    } catch {
      // ignore
    }
  }

  console.log(fmt.green("Uninstalled local agyhub service and binary."));
  console.log(fmt.dim(`Config preserved at: ${config.configDir}`));
  console.log(fmt.dim(`State preserved at:  ${config.stateDir}`));
}

function controlSystemdService(action: "start" | "stop" | "restart"): { ok: boolean; error?: string } {
  const res = spawnSync("systemctl", ["--user", action, SERVICE_NAME], { encoding: "utf8" });
  if (res.status === 0) return { ok: true };
  return { ok: false, error: (res.stderr || res.stdout || `systemctl ${action} failed`).trim() };
}

function readSystemdLogs(lines = 80): { ok: boolean; lines: string[]; error?: string } {
  const res = spawnSync(
    "journalctl",
    ["--user", "-u", SERVICE_NAME, "-n", String(lines), "--no-pager"],
    { encoding: "utf8", timeout: 5000 },
  );
  if (res.status !== 0) {
    return {
      ok: false,
      lines: [],
      error: (res.stderr || "Unable to read journalctl logs").trim(),
    };
  }
  const out = (res.stdout || "").split(/\r?\n/).filter((l) => l.length > 0);
  return { ok: true, lines: out };
}

async function launchWebUi(
  config: BridgeConfig,
  auth: AuthManager,
  opts: {
    initialTab: WebUiTab;
    noOpen?: boolean;
    uiPort?: number;
    fallbackToCliSetup?: boolean;
  },
): Promise<boolean> {
  if (!opts.noOpen && !canOpenBrowser()) {
    if (opts.fallbackToCliSetup) {
      console.log(
        fmt.dim("No graphical browser session detected — falling back to terminal setup wizard.\n"),
      );
      return false;
    }
  }

  let resolveDone: (() => void) | null = null;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const handle = await startWebUiServer(
    {
      config,
      auth,
      versionInfo: getVersionInfo(),
      initialTab: opts.initialTab,
      hasBinary,
      probeBwrap,
      detectCloudflaredEnvironment,
      isSystemdUserActive,
      isServiceActive,
      installService: () => installService(true),
      enableService: tryEnableService,
      controlService: controlSystemdService,
      readLogs: readSystemdLogs,
      checkHealthz: checkUrlHealthz,
      onShutdown: () => resolveDone?.(),
    },
    { port: opts.uiPort },
  );

  if (!opts.noOpen) {
    const opened = openBrowserUrl(handle.url);
    if (!opened && opts.fallbackToCliSetup) {
      await handle.close();
      console.log(
        fmt.dim("Could not launch a local browser — falling back to terminal setup wizard.\n"),
      );
      return false;
    }
  }

  console.log(`${fmt.bold(fmt.cyan("agyhub Web UI"))} running at ${fmt.bold(handle.url)}`);
  console.log(
    fmt.dim(
      opts.fallbackToCliSetup
        ? 'Localhost-only with ephemeral session token. Press Ctrl+C to exit, or run "agyhub setup --cli" for terminal setup.'
        : "Localhost-only with ephemeral session token. Press Ctrl+C to stop the UI server.",
    ),
  );

  const onSignal = () => {
    void handle.close().finally(() => resolveDone?.());
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  await donePromise;
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  return true;
}

async function main(): Promise<void> {
  if (cmd === "-v" || cmd === "--version" || cmd === "version") {
    printVersion();
    return;
  }

  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  const config = loadOrInitConfig();
  const auth = new AuthManager(config);

  if (!cmd) {
    await printStatusBanner(config, auth);
    console.log("");
    printHelp();
    return;
  }

  if (cmd === "setup") {
    const forceCli = argv.includes("--cli");
    const noOpen = argv.includes("--no-open");
    const uiPortStr = getFlagValue(argv, "--ui-port");
    const uiPort = uiPortStr ? Number(uiPortStr) : undefined;
    if (uiPort !== undefined && (!Number.isInteger(uiPort) || uiPort < 0 || uiPort > 65535)) {
      console.error("Invalid --ui-port value");
      process.exit(1);
    }
    if (!forceCli) {
      const ranUi = await launchWebUi(config, auth, {
        initialTab: "setup",
        noOpen,
        uiPort,
        fallbackToCliSetup: true,
      });
      if (ranUi) return;
    }
    await runSetupWizard(config, auth);
    return;
  }

  if (cmd === "ui" || cmd === "web" || cmd === "dashboard") {
    const noOpen = argv.includes("--no-open");
    const tabArg = (getFlagValue(argv, "--tab") ?? "status") as WebUiTab;
    const validTabs: readonly WebUiTab[] = ["setup", "status", "settings", "tokens"];
    const initialTab: WebUiTab = validTabs.includes(tabArg) ? tabArg : "status";
    const uiPortStr = getFlagValue(argv, "--ui-port") ?? getFlagValue(argv, "--port");
    const uiPort = uiPortStr ? Number(uiPortStr) : undefined;
    if (uiPort !== undefined && (!Number.isInteger(uiPort) || uiPort < 0 || uiPort > 65535)) {
      console.error("Invalid --port/--ui-port value");
      process.exit(1);
    }
    await launchWebUi(config, auth, { initialTab, noOpen, uiPort, fallbackToCliSetup: false });
    return;
  }

  if (cmd === "doctor") {
    await runDoctor(config);
    return;
  }

  if (cmd === "settings") {
    if (argv.includes("--ui")) {
      const noOpen = argv.includes("--no-open");
      await launchWebUi(config, auth, { initialTab: "settings", noOpen, fallbackToCliSetup: false });
      return;
    }
    await runSettingsMenu(config, {
      useColor: USE_COLOR,
      isServiceActive,
      restartService: () =>
        spawnSync("systemctl", ["--user", "restart", SERVICE_NAME], { stdio: "inherit" }).status === 0,
      checkHealthz: (port) => checkUrlHealthz(`http://127.0.0.1:${port}/healthz`),
    });
    return;
  }

  if (cmd === "config") {
    const sub = argv[1];
    if (!sub) {
      const { configDir, stateDir, ...publicConfig } = config;
      console.log(
        JSON.stringify({ configFile: path.join(configDir, "config.json"), stateDir, ...publicConfig }, null, 2),
      );
      return;
    }
    if (sub === "edit" || sub === "menu") {
      await runSettingsMenu(config, {
        useColor: USE_COLOR,
        isServiceActive,
        restartService: () =>
          spawnSync("systemctl", ["--user", "restart", SERVICE_NAME], { stdio: "inherit" }).status === 0,
        checkHealthz: (port) => checkUrlHealthz(`http://127.0.0.1:${port}/healthz`),
      });
      return;
    }
    if (sub === "get") {
      const key = argv[2];
      if (!key) {
        console.error("Usage: agyhub config get <key>");
        process.exit(1);
      }
      const res = getSettingValue(config, key);
      if (!res.ok) {
        console.error(res.error);
        process.exit(1);
      }
      console.log(Array.isArray(res.value) ? JSON.stringify(res.value) : String(res.value));
      return;
    }
    if (sub === "set") {
      const restartFlag = argv.slice(2).includes("--restart");
      const rest = argv.slice(2).filter((arg) => arg !== "--restart");
      const key = rest[0];
      if (!key || rest.length < 2) {
        console.error("Usage: agyhub config set <key> <value> [--restart]");
        process.exit(1);
      }
      const rawValue = rest.slice(1).join(" ");
      const res = applySettingValue(config, key, rawValue, { durationBareUnit: "ms" });
      if (!res.ok) {
        console.error(res.error);
        process.exit(1);
      }
      saveConfig(config);
      const rendered = Array.isArray(res.value) ? JSON.stringify(res.value) : String(res.value);
      console.log(`${key} = ${rendered}`);
      if (res.warning) console.error(`Warning: ${res.warning}`);
      if (res.note) console.error(`Note: ${res.note}`);
      if (isServiceActive()) {
        if (restartFlag) {
          console.log(`Restarting ${SERVICE_NAME}...`);
          const r = spawnSync("systemctl", ["--user", "restart", SERVICE_NAME], { stdio: "inherit" });
          process.exit(r.status ?? 0);
        } else {
          console.log('Run "agyhub restart" to apply changes to the running service.');
        }
      }
      return;
    }
    console.error("Usage: agyhub config [get <key> | set <key> <value> [--restart] | edit]");
    process.exit(1);
  }

  if (cmd === "update") {
    runUpdate(argv.includes("--force"));
    return;
  }

  if (cmd === "uninstall") {
    await runUninstall(config, argv.includes("--yes") || argv.includes("-y"));
    return;
  }

  if (cmd === "status") {
    await printStatusBanner(config, auth);
    if (isSystemdUserActive()) {
      console.log("");
      spawnSync("systemctl", ["--user", "status", SERVICE_NAME, "--no-pager"], {
        stdio: "inherit",
      });
    }
    return;
  }

  if (cmd === "stop") {
    const res = spawnSync("systemctl", ["--user", "stop", SERVICE_NAME], { stdio: "inherit" });
    process.exit(res.status ?? 0);
  }

  if (cmd === "restart") {
    const res = spawnSync("systemctl", ["--user", "restart", SERVICE_NAME], { stdio: "inherit" });
    process.exit(res.status ?? 0);
  }

  if (cmd === "logs") {
    const follow = argv.includes("-f") || argv.includes("--follow");
    const jArgs = ["--user", "-u", SERVICE_NAME, "-n", "50", "--no-pager"];
    if (follow) jArgs.push("-f");
    const res = spawnSync("journalctl", jArgs, { stdio: "inherit" });
    process.exit(res.status ?? 0);
  }

  if (cmd === "init") {
    const publicUrl = getFlagValue(argv, "--public-url");
    const cfTeam = getFlagValue(argv, "--cf-team");
    const cfAud = getFlagValue(argv, "--cf-aud");
    const portStr = getFlagValue(argv, "--port");

    let changed = false;
    if (publicUrl) {
      config.publicBaseUrl = publicUrl.replace(/\/+$/, "");
      changed = true;
    }
    if (cfTeam !== undefined) {
      const normalized = normalizeCfTeam(cfTeam);
      config.cfAccessTeam = normalized.team;
      if (normalized.changed) {
        console.error(`Normalized --cf-team to subdomain: "${normalized.team}"`);
      }
      changed = true;
    }
    if (cfAud !== undefined) {
      const audCheck = validateCfAud(cfAud);
      if (!audCheck.valid) {
        console.error(`Warning: ${audCheck.warning}`);
      }
      config.cfAccessAud = cfAud.trim();
      changed = true;
    }
    if (portStr) {
      const parsed = Number(portStr);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        console.error("Invalid --port value");
        process.exit(1);
      }
      config.port = parsed;
      changed = true;
    }
    if (argv.includes("--agy-sandbox")) {
      config.agySandbox = true;
      changed = true;
    }
    if (argv.includes("--no-agy-sandbox")) {
      config.agySandbox = false;
      changed = true;
    }
    if (changed) saveConfig(config);

    console.log(
      JSON.stringify(
        {
          configDir: config.configDir,
          stateDir: config.stateDir,
          listen: `${config.host}:${config.port}`,
          publicBaseUrl: config.publicBaseUrl,
          allowedRoots: config.allowedRoots,
          commandSandbox: probeBwrap() ? "bwrap" : "allowlist",
          agySandbox: config.agySandbox,
          cfAccessConfigured: Boolean(config.cfAccessTeam && config.cfAccessAud),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "install-service") {
    installService();
    return;
  }

  if (cmd === "token") {
    const sub = argv[1];
    if (sub === "create") {
      const label = argv[2] || "cli";
      console.log(auth.createBearerToken(label));
      return;
    }
    if (sub === "list") {
      const tokens = auth.listTokens();
      if (tokens.length === 0) {
        console.log("No static Bearer tokens configured.");
        return;
      }
      for (const t of tokens) {
        console.log(`${t.id}  ${t.label.padEnd(20)}  ${t.createdAt}`);
      }
      return;
    }
    if (sub === "revoke" && argv[2]) {
      const removed = auth.revokeToken(argv[2]);
      if (removed) {
        console.log(fmt.green(`Revoked token: ${argv[2]}`));
      } else {
        console.error(`No token found matching: ${argv[2]}`);
        process.exit(1);
      }
      return;
    }
    console.error("Usage: agyhub token <create [label] | list | revoke <id|label>>");
    process.exit(1);
  }

  if (cmd === "revoke-all") {
    auth.revokeAll();
    console.log(fmt.green("Revoked all static Bearer tokens and OAuth refresh/access tokens."));
    return;
  }

  if (cmd === "start") {
    const agy = new AgyOrchestrator(config);
    const server = createBridgeHttpServer({ config, auth, agy });
    const sandbox = probeBwrap() ? "bwrap" : "allowlist";

    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        console.error(
          `Error: port ${config.port} is already in use — the bridge is likely already running. Check: agyhub status`,
        );
        process.exit(1);
      }
      console.error(`Server error: ${err.message}`);
      process.exit(1);
    });

    server.listen(config.port, config.host, () => {
      console.log(
        `agyhub listening on http://${config.host}:${config.port} (public: ${config.publicBaseUrl}/mcp, commandSandbox: ${sandbox}, agySandbox: ${config.agySandbox})`,
      );
    });

    const shutdown = () => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  console.error(fmt.red(`Unknown command: ${cmd}\n`));
  printHelp();
  process.exit(1);
}

void main();
