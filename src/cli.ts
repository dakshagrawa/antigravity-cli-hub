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

const argv = process.argv.slice(2);
const cmd = argv[0];

function printHelp(): void {
  console.log(`agy-cli-hub (Antigravity-CLI Hub / Antigravity CLI Bridge)

Usage:
  agy-cli-hub setup                   Interactive guided setup wizard (recommended)
  agy-cli-hub update [--force]        Update to the latest version from GitHub and restart service
  agy-cli-hub init [options]          Initialize or update ~/.config/agy-mcp-bridge/config.json
  agy-cli-hub start                   Start the MCP HTTP server (binds 127.0.0.1 only)
  agy-cli-hub token create [label]    Mint a revocable static Bearer token (shown once)
  agy-cli-hub revoke-all              Revoke all Bearer tokens and OAuth refresh/access tokens
  agy-cli-hub install-service         Write systemd user unit and agy-mcp-bridge-ctl helper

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
Description=Antigravity CLI Bridge (agy-cli-hub)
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

async function runSetupWizard(config: BridgeConfig, auth: AuthManager): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const agyOk = hasBinary("agy");
    const bwrapOk = probeBwrap();
    const cfOk = hasBinary("cloudflared");
    const systemdOk = isSystemdUserActive();

    console.log("\n=== agy-cli-hub Setup Wizard (Antigravity CLI Bridge) ===\n");
    console.log("Environment checks:");
    console.log(`  node          : OK (${process.version})`);
    console.log(`  agy CLI       : ${agyOk ? "OK" : "not found (desktop tools still work)"}`);
    console.log(
      `  bwrap         : ${bwrapOk ? "OK (automatic secret-dir hiding enabled)" : "unavailable (using fail-closed allowlist)"}`,
    );
    console.log(`  cloudflared   : ${cfOk ? "OK" : "not installed (only needed for Gemini Web/Mobile)"}`);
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

      if (systemdOk) {
        const startAns = (await rl.question("Install and start systemd user service now? [Y/n]: "))
          .trim()
          .toLowerCase();
        if (startAns !== "n" && startAns !== "no") {
          installService(true);
          if (tryEnableService()) {
            console.log("Service installed and started (manage with: agy-mcp-bridge-ctl status).");
          }
        }
      }

      console.log("\nLocal Bearer token (shown once — save it safely):");
      console.log(`  ${token}`);
      console.log(`\nMCP endpoint: http://127.0.0.1:${config.port}/mcp`);
      console.log('Header:       Authorization: Bearer <token>\n');
      return;
    }

    const urlAns = (
      await rl.question(`\nPublic HTTPS URL (default ${config.publicBaseUrl.startsWith("https://") ? config.publicBaseUrl : "https://agy.yourdomain.com"}): `)
    ).trim();
    const publicUrl = (
      urlAns ||
      (config.publicBaseUrl.startsWith("https://")
        ? config.publicBaseUrl
        : "https://agy.yourdomain.com")
    ).replace(/\/+$/, "");

    let host = "agy.yourdomain.com";
    try {
      host = new URL(publicUrl).host;
    } catch {
      console.error(`Invalid URL: ${publicUrl}`);
      process.exit(1);
    }

    const teamAns = (
      await rl.question(`Cloudflare Access team name (optional now, current: "${config.cfAccessTeam}"): `)
    ).trim();
    const audAns = (
      await rl.question(`Cloudflare Access AUD tag for /authorize (optional now): `)
    ).trim();

    config.publicBaseUrl = publicUrl;
    if (teamAns) config.cfAccessTeam = teamAns;
    if (audAns) config.cfAccessAud = audAns;
    saveConfig(config);
    console.log(`\nSaved config to ${path.join(config.configDir, "config.json")}`);

    if (systemdOk) {
      const startAns = (await rl.question("Install and start systemd user service now? [Y/n]: "))
        .trim()
        .toLowerCase();
      if (startAns !== "n" && startAns !== "no") {
        installService(true);
        if (tryEnableService()) {
          console.log("Service installed and started (manage with: agy-mcp-bridge-ctl status).");
        }
      }
    }

    const teamDisplay = config.cfAccessTeam || "<YOUR_TEAM>";
    const audDisplay = config.cfAccessAud || "<YOUR_ACCESS_AUD_TAG>";

    console.log("\n--- Next Steps (Cloudflare Tunnel + Access) ---");
    console.log("1. Add these ingress rules to your cloudflared config BEFORE http_status:404:");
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
    console.log(`2. Route DNS: cloudflared tunnel route dns <TUNNEL_NAME> ${host}`);
    console.log(`3. In Cloudflare Zero Trust -> Access -> Applications, protect "${host}" path "authorize" for your email only.`);
    console.log(`4. In Gemini (gemini.google.com) -> Settings -> Connected Apps -> Add a custom app:`);
    console.log(`   Name: Antigravity CLI Bridge`);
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
          `Working tree in ${pkgRoot} has uncommitted changes. Commit/stash them or run: agy-cli-hub update --force`,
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
  console.log("agy-cli-hub updated successfully.");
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
      config.cfAccessTeam = cfTeam;
      changed = true;
    }
    if (cfAud !== undefined) {
      config.cfAccessAud = cfAud;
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

  if (cmd === "start" || !cmd) {
    const agy = new AgyOrchestrator(config);
    const server = createBridgeHttpServer({ config, auth, agy });
    const sandbox = probeBwrap() ? "bwrap" : "allowlist";

    server.listen(config.port, config.host, () => {
      console.log(
        `agy-cli-hub listening on http://${config.host}:${config.port} (public: ${config.publicBaseUrl}/mcp, commandSandbox: ${sandbox}, agySandbox: ${config.agySandbox})`,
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
