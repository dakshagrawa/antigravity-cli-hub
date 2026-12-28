#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgyOrchestrator } from "./agy.js";
import { AuthManager } from "./auth.js";
import { loadOrInitConfig, saveConfig } from "./config.js";
import { probeBwrap } from "./guard.js";
import { createBridgeHttpServer } from "./server.js";

const argv = process.argv.slice(2);
const cmd = argv[0];

function printHelp(): void {
  console.log(`antigravity-mcp-hub (Antigravity MCP Bridge) — Self-hosted Streamable HTTP MCP bridge for Antigravity (agy)

Usage:
  agy-mcp-bridge init [options]       Initialize or update ~/.config/agy-mcp-bridge/config.json
  agy-mcp-bridge start                Start the MCP HTTP server (binds 127.0.0.1 only)
  agy-mcp-bridge token create [label] Mint a revocable static Bearer token (shown once)
  agy-mcp-bridge revoke-all           Revoke all Bearer tokens and OAuth refresh/access tokens
  agy-mcp-bridge install-service      Write systemd user unit and agy-mcp-bridge-ctl helper

Init options:
  --public-url <url>    Public HTTPS base URL (e.g. https://agy.example.com)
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

function installService(): void {
  const scriptPath = path.resolve(fileURLToPath(import.meta.url));
  const nodeBin = process.execPath;
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const unitDir = path.join(xdgConfig, "systemd", "user");
  const unitPath = path.join(unitDir, "agy-mcp-bridge.service");
  const localBin = path.join(os.homedir(), ".local", "bin");
  const ctlPath = path.join(localBin, "agy-mcp-bridge-ctl");

  const unit = `[Unit]
Description=AGY & Desktop MCP Bridge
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

function main(): void {
  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  const config = loadOrInitConfig();
  const auth = new AuthManager(config);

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
        `agy-mcp-bridge listening on http://${config.host}:${config.port} (public: ${config.publicBaseUrl}/mcp, commandSandbox: ${sandbox}, agySandbox: ${config.agySandbox})`,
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

main();
