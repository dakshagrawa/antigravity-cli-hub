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
  detectCloudflaredEnvironment,
  normalizeCfTeam,
  validateCfAud,
} from "./setup-helpers.js";

const argv = process.argv.slice(2);
const cmd = argv[0];

function printHelp(): void {
  console.log(`agyhub (Antigravity-CLI Hub / Antigravity-CLI Bridge)

Usage:
  agyhub                        Show live bridge status and commands
  agyhub setup                  Interactive guided setup wizard (recommended)
  agyhub status                 Check bridge health and systemd service
  agyhub start                  Start the MCP HTTP server in foreground (127.0.0.1 only)
  agyhub stop                   Stop the background systemd service
  agyhub restart                Restart the background systemd service
  agyhub logs                   View recent background service logs
  agyhub update [--force]       Update to the latest version from GitHub and restart service
  agyhub init [options]         Initialize or update ~/.config/agy-mcp-bridge/config.json
  agyhub token create [label]   Mint a revocable static Bearer token (shown once)
  agyhub revoke-all             Revoke all Bearer tokens and OAuth refresh/access tokens
  agyhub install-service        Write systemd user unit and agy-mcp-bridge-ctl helper

Init options:
  --public-url <url>    Public HTTPS base URL (e.g. https://agy.yourdomain.com)
  --cf-team <team>      Cloudflare Access team name (subdomain before .cloudflareaccess.com)
  --cf-aud <aud>        Cloudflare Access Application AUD tag for /authorize
  --port <port>         Localhost port (default: 9122)
  --agy-sandbox         Pass --sandbox to agy CLI invocations (default: false)
  --no-agy-sandbox      Do not pass --sandbox to agy CLI invocations
  -h, --help            Show this help message`);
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

function installService(silent = false): { unitPath: string; ctlPath: string } {
  const scriptPath = path.resolve(fileURLToPath(import.meta.url));
  const nodeBin = process.execPath;
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const unitDir = path.join(xdgConfig, "systemd", "user");
  const unitPath = path.join(unitDir, "agy-mcp-bridge.service");
  const localBin = path.join(os.homedir(), ".local", "bin");
  const ctlPath = path.join(localBin, "agy-mcp-bridge-ctl");

  const unit = `[Unit]
Description=Antigravity-CLI Bridge (agy-cli-hub)
After=network-online.target

[Service]
Type=simple
ExecStart=${nodeBin} ${scriptPath} start
Restart=on-failure
RestartSec=3
Environment=PATH=${localBin}:/usr/local/bin:/usr/bin:/bin

[Install]
WantedBy=default.target
`;

  const ctl = `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-status}" in
  start)   exec systemctl --user start agy-mcp-bridge.service ;;
  stop)    exec systemctl --user stop agy-mcp-bridge.service ;;
  restart) exec systemctl --user restart agy-mcp-bridge.service ;;
  status)  exec systemctl --user status agy-mcp-bridge.service --no-pager ;;
  logs)    exec journalctl --user -u agy-mcp-bridge.service -n 50 --no-pager ;;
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
            "systemctl --user enable --now agy-mcp-bridge.service",
            "agy-mcp-bridge-ctl status",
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
  const r2 = spawnSync("systemctl", ["--user", "enable", "--now", "agy-mcp-bridge.service"], {
    stdio: "inherit",
  });
  return r2.status === 0;
}

async function checkLocalHealthz(port: number): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: controller.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

async function runSetupWizard(config: BridgeConfig, auth: AuthManager): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const agyOk = hasBinary("agy");
    const bwrapOk = probeBwrap();
    const cfOk = hasBinary("cloudflared");
    const systemdOk = isSystemdUserActive();
    const cfEnv = cfOk ? detectCloudflaredEnvironment() : { mode: "none" as const, existingTunnels: [] };

    console.log("\n=== agy-cli-hub Setup Wizard (Antigravity-CLI Bridge) ===\n");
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
    console.log(`  systemd --user: ${systemdOk ? "OK" : "inactive (run manually with: agy-cli-hub start)"}`);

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
            const healthy = await checkLocalHealthz(config.port);
            console.log(
              healthy
                ? "Service installed, started, and healthy (manage with: agy-mcp-bridge-ctl status)."
                : "Service installed and started (manage with: agy-mcp-bridge-ctl status | logs).",
            );
          }
        }
      }

      console.log("\nLocal Bearer token (shown once — save it safely):");
      console.log(`  ${token}`);
      console.log(`\nMCP endpoint: http://127.0.0.1:${config.port}/mcp`);
      console.log("Header:       Authorization: Bearer <token>");
      if (!serviceStarted) {
        console.log("Start server: agy-cli-hub start");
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
      await rl.question(
        "Cloudflare Access 64-char hex AUD tag for /authorize (optional now): ",
      )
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
          const healthy = await checkLocalHealthz(config.port);
          console.log(
            healthy
              ? "Service installed, started, and verified healthy at http://127.0.0.1:" + config.port + "/healthz (manage with: agy-mcp-bridge-ctl status)."
              : "Service installed and started (check status with: agy-mcp-bridge-ctl status | logs).",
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
      console.log(`${step++}. Start the bridge: agy-cli-hub start (or run: agy-cli-hub install-service)`);
    }

    if (cfEnv.existingTunnels.length > 0) {
      console.log(
        `${step++}. Reuse an existing tunnel (${cfEnv.existingTunnels.join(", ")}):`,
      );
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
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
        const shortLink = path.join(binDir, "agyhub");
        try {
          if (fs.existsSync(shortLink) || fs.lstatSync(shortLink).isSymbolicLink()) {
            fs.unlinkSync(shortLink);
          }
        } catch {
          // link does not exist yet
        }
        fs.symlinkSync(cliEntry, shortLink);
      }
    }
  } else {
    const res = spawnSync(
      "npm",
      ["install", "-g", "github:dakshagrawa/antigravity-cli-hub"],
      { stdio: "inherit" },
    );
    if (res.status !== 0) {
      console.error("Update failed via npm install -g.");
      process.exit(res.status ?? 1);
    }
  }

  const active = spawnSync("systemctl", ["--user", "is-active", "--quiet", "agy-mcp-bridge.service"]);
  if (active.status === 0) {
    console.log("Restarting agy-mcp-bridge.service...");
    spawnSync("systemctl", ["--user", "restart", "agy-mcp-bridge.service"], { stdio: "inherit" });
  }
  console.log("agyhub updated successfully.");
}

async function main(): Promise<void> {
  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  const config = loadOrInitConfig();
  const auth = new AuthManager(config);

  if (cmd === "setup") {
    await runSetupWizard(config, auth);
    return;
  }

  if (cmd === "update") {
    runUpdate(argv.includes("--force"));
    return;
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

  if (cmd === "token" && argv[1] === "create") {
    const label = argv[2] || "cli";
    const token = auth.createBearerToken(label);
    console.log(token);
    return;
  }

  if (cmd === "revoke-all") {
    auth.revokeAll();
    console.log("Revoked all static Bearer tokens and OAuth refresh/access tokens.");
    return;
  }

  if (!cmd) {
    const healthy = await checkLocalHealthz(config.port);
    console.log(
      healthy
        ? `Status: running on http://${config.host}:${config.port} (public: ${config.publicBaseUrl}/mcp)\n`
        : `Status: stopped (port ${config.port})\n`,
    );
    printHelp();
    return;
  }

  if (cmd === "status") {
    const healthy = await checkLocalHealthz(config.port);
    console.log(
      healthy
        ? `Health: OK (http://${config.host}:${config.port}/healthz, public: ${config.publicBaseUrl}/mcp)`
        : `Health: not responding on http://${config.host}:${config.port}/healthz`,
    );
    if (isSystemdUserActive()) {
      spawnSync("systemctl", ["--user", "status", "agy-mcp-bridge.service", "--no-pager"], {
        stdio: "inherit",
      });
    }
    return;
  }

  if (cmd === "stop") {
    const res = spawnSync("systemctl", ["--user", "stop", "agy-mcp-bridge.service"], {
      stdio: "inherit",
    });
    process.exit(res.status ?? 0);
  }

  if (cmd === "restart") {
    const res = spawnSync("systemctl", ["--user", "restart", "agy-mcp-bridge.service"], {
      stdio: "inherit",
    });
    process.exit(res.status ?? 0);
  }

  if (cmd === "logs") {
    const res = spawnSync(
      "journalctl",
      ["--user", "-u", "agy-mcp-bridge.service", "-n", "50", "--no-pager"],
      { stdio: "inherit" },
    );
    process.exit(res.status ?? 0);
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

  printHelp();
  process.exit(1);
}

void main();
