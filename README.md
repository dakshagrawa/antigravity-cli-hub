<div align="center">

# Antigravity-CLI Hub

Self-hosted MCP server that connects Gemini and other MCP clients to your local Google Antigravity (`agy`) sessions and Linux desktop.

In Gemini it shows up as **Antigravity-CLI Bridge**. You run it from the terminal with **`agyhub`**.

<p>
  <a href="https://github.com/dakshagrawa/antigravity-cli-hub/actions/workflows/ci.yml">
    <img src="https://github.com/dakshagrawa/antigravity-cli-hub/actions/workflows/ci.yml/badge.svg" alt="CI status" />
  </a>
  <a href="https://github.com/dakshagrawa/antigravity-cli-hub/releases/latest">
    <img src="https://img.shields.io/github/v/release/dakshagrawa/antigravity-cli-hub?label=release" alt="Latest release" />
  </a>
  <a href="https://github.com/dakshagrawa/antigravity-cli-hub/blob/main/LICENSE">
    <img src="https://img.shields.io/github/license/dakshagrawa/antigravity-cli-hub" alt="MIT license" />
  </a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933" alt="Node 20 or higher" />
</p>

[Install](#quick-start) · [Connect Gemini](#connect-gemini) · [Tools](#tools) · [Security](#security) · [Setup guide](docs/SETUP.md)

</div>

---

I built this because I wanted Gemini on my phone and browser to kick off local `agy` sessions, check on running jobs, and edit files or run dev commands on my Linux machine without paying for a cloud box or exposing my SSH keys.

It runs as one small Node.js process on `127.0.0.1` (around 40 MB of RAM) with three runtime dependencies: `@modelcontextprotocol/sdk`, `zod`, and `jose`. There is no database server, no Docker stack, and no paid identity provider. OAuth 2.1 login is gated by your own Cloudflare Access policy.

## Quick start

### One-line setup (`curl`)

```bash
curl -fsSL https://raw.githubusercontent.com/dakshagrawa/antigravity-cli-hub/main/install.sh | bash
```

This clones the repo into `~/.local/share/antigravity-cli-hub`, builds it, puts `agyhub` in `~/.local/bin`, and opens the setup wizard right away. It still needs `git`, Node.js 20+, and `npm` under the hood. Pass `AGY_SKIP_SETUP=1` if you want to install without launching the wizard.

### Install with `npm`

```bash
npm install -g github:dakshagrawa/antigravity-cli-hub
agyhub setup
```

<details>
<summary>Build from source instead</summary>

```bash
git clone https://github.com/dakshagrawa/antigravity-cli-hub.git
cd antigravity-cli-hub
npm install
npm run build
npm link
agyhub setup
```

</details>

### What `agyhub setup` does

By default, `agyhub setup` opens a local Web UI in your browser (bound to `127.0.0.1` with a one-time session token). If no graphical browser session is detected (for example over SSH or on a headless machine), if browser launch fails, or if you pass `agyhub setup --cli`, it falls back automatically to the terminal setup wizard.

Both the Web UI and CLI wizard check your machine (`node`, `agy`, `bwrap`, `cloudflared`, and `systemd --user`), save your config to `~/.config/agy-mcp-bridge/config.json`, and offer to install and start the background service for you.

If you pick **local mode**, you are done as soon as the wizard creates your Bearer token. If you pick **Gemini Web/Mobile mode**, it gives you the exact Cloudflare Tunnel instructions for your domain (supporting both local `config.yml` and dashboard-managed `--token` tunnels) so you can expose HTTPS safely over Cloudflare's free tier (full walkthrough in [docs/SETUP.md](docs/SETUP.md)).

You can reopen the local Web UI anytime with `agyhub ui` (or `agyhub settings --ui`) to view live status and doctor checks, start/stop/restart the `systemd --user` service, inspect recent logs, edit settings, and mint or revoke Bearer tokens.

> **About `bwrap` (Bubblewrap):** You do not need to install or configure it yourself. If your Linux system already has `bwrap`, commands run with your home folder and `/tmp` writable while `/etc`, `/usr`, and your secret directories (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.cloudflared`, `~/.config/sops`, `~/.config/agy-mcp-bridge`) stay read-only or hidden. If `bwrap` is not available, commands fall back automatically to a strict allowlist.

## How it fits together

```mermaid
flowchart LR
  subgraph Clients["Clients"]
    GW["Gemini Web / Mobile"]
    CLI["Gemini CLI / API / Scripts"]
  end

  subgraph Edge["Cloudflare (free tier)"]
    CFA["Cloudflare Access\n(/authorize only)"]
    TUN["Cloudflare Tunnel"]
  end

  subgraph Local["Your Linux machine (127.0.0.1:9122)"]
    SRV["agyhub\n(/mcp)"]
    AGY["agy CLI\n(max 2 jobs)"]
    DESK["Desktop tools"]
  end

  GW -->|"1. Browser login"| CFA --> TUN --> SRV
  GW -->|"2. Token + MCP calls"| TUN
  CLI -->|"Bearer token"| TUN
  SRV --> AGY
  SRV --> DESK
```

## Connect Gemini

**Gemini Web and Mobile (`gemini.google.com`)**

1. Open **Settings**, then **Connected Apps**, then **Add a custom app**.
2. Name it `Antigravity-CLI Bridge`.
3. Paste `https://agy.yourdomain.com/mcp`.
4. Sign in through Cloudflare Access and click **Allow**.
5. Type `@` in a chat to call it.

**Gemini CLI, API scripts, or other local MCP clients**

Create a revocable Bearer token (it prints once; only the SHA-256 hash is saved):

```bash
agyhub token create my-cli
```

Send it in `Authorization: Bearer <token>` to `https://agy.yourdomain.com/mcp` or `http://127.0.0.1:9122/mcp`.

## Tools

### Antigravity session tools

| Tool | What it does |
| :--- | :--- |
| `agy_list_sessions` | Lists Antigravity CLI (`source: "cli"`) and Desktop (`source: "desktop"`) sessions newest-first, plus active bridge jobs. Supports `query`, `source`, `offset`, and `limit`. |
| `agy_start_session` | Starts a session. Defaults to `target: "cli"` for hands-off background tasks; set `target: "desktop"` for major tasks needing user oversight (uses the LS API when available, or saves a Desktop handoff packet). Supports `seedFromConversationId`. |
| `agy_send_message` | Sends a follow-up prompt to an existing CLI session by `conversationId`. Desktop-only sessions return clear guidance to read and seed a new session instead. |
| `agy_get_job` | Checks status, recent output lines, and the final reply for a running or finished job. |
| `agy_cancel_job` | Stops a running `agy` job (`SIGTERM`, then `SIGKILL`). |
| `agy_read_session` | Reads Desktop metadata and recent output or transcript text from a CLI or Desktop session. |

### Desktop tools

| Tool | What it does |
| :--- | :--- |
| `desktop_system_status` | Reports load average, memory, uptime, display session, sandbox mode, and active `agy` and command jobs. |
| `desktop_files_list` | Lists files inside `allowedRoots` while hiding dotfiles by default and always skipping blocked credential paths. Supports `includeHidden`, `type`, `query`, `sort`, `offset`, and `maxEntries`. |
| `desktop_file_read` | Reads a text file or line range inside `allowedRoots` (up to 100 KB). |
| `desktop_file_write` | Creates, overwrites, or runs a targeted find/replace edit inside `allowedRoots`. |
| `desktop_run_command` | Runs a sandboxed command with writable `allowedRoots`, `/tmp`, and `/dev/shm`, read-only system trees, stripped env, and hidden secret folders. Synchronous by default; pass `background: true`, `waitSeconds`, or `timeoutSeconds > 120` to run as an async job. |
| `desktop_get_command_job` | Checks status, exit code, and bounded stdout/stderr tail for a background command job. |
| `desktop_cancel_command_job` | Stops a running background command job (`SIGTERM`, then `SIGKILL`). |
| `desktop_open` | Opens an `http(s)` URL or allowed local file with `xdg-open`. |

## CLI commands

```bash
agyhub                             # Show live status and commands
agyhub setup [--cli]               # Guided setup (opens local Web UI, falls back to CLI)
agyhub ui [--tab <tab>] [--no-open] # Open local Web UI (setup, status, settings, tokens)
agyhub settings [--ui]             # Interactive menu to edit config values (or --ui for Web UI)
agyhub status                      # Check bridge health and systemd service
agyhub doctor                      # Run environment, config, and endpoint checks
agyhub start                       # Run server in foreground (127.0.0.1:<port>)
agyhub stop                        # Stop the background service
agyhub restart                     # Restart the background service
agyhub logs [-f]                   # View or stream recent service logs
agyhub config [get|set]            # Show, read, or update config values
agyhub token create [label]        # Mint a revocable Bearer token
agyhub token list                  # List active Bearer tokens
agyhub token revoke <id|label>     # Revoke a single Bearer token
agyhub revoke-all                  # Immediately revoke all tokens and sessions
agyhub update [--force]            # Pull latest release, rebuild, and restart
agyhub uninstall [--yes]           # Stop service and remove local binary
agyhub version                     # Print version (also -v, --version)
```

## Security

Full details and vulnerability reporting live in [SECURITY.md](SECURITY.md). The short version:

- The server only binds to `127.0.0.1`. It refuses `0.0.0.0`.
- The local Web UI (`agyhub setup` / `agyhub ui`) binds only to `127.0.0.1` on an ephemeral port, requires a per-session 32-byte `X-Agyhub-Token` (stripped from the browser URL bar on load), enforces localhost-only `Host` and `Origin` checks, and sends `X-Frame-Options: DENY` and a strict CSP.
- Browser login on `/authorize` verifies your Cloudflare Access JWT and sets `X-Frame-Options: DENY` and a strict CSP. Dynamic client registration only accepts redirect URIs in your allowlist, and PKCE (`S256`) is mandatory.
- File tools resolve symlinks with `realpath` before checking `allowedRoots`, and block `.env`, `.env.*`, `*.pem`, `*.key`, `.ssh`, `.gnupg`, `.aws`, `.cloudflared`, `.config/sops`, `.config/agy-mcp-bridge`, `/etc`, `/root`, `/proc`, and `/sys`.
- Full command isolation requires `bwrap`. If `bwrap` is unavailable, fallback mode allows only basic non-exec utilities and `git` (blocking `find -exec`, `git -c`, and interpreters like `python3`/`node`/`npm`/`uv` unless `allowUnsandboxedCommands` is enabled).
- Remote callers cannot pass `--dangerously-skip-permissions`, raise `agyMaxMode`, or toggle `agySandbox`. Concurrent `agy` and command jobs are each capped at 2 by default.
- Every tool call is logged to `~/.local/state/agy-mcp-bridge/audit.jsonl` without raw tokens. `agyhub revoke-all` kills every active Bearer, refresh, and JWT token immediately.

<details>
<summary>Configuration reference (<code>~/.config/agy-mcp-bridge/config.json</code>)</summary>

| Key | Default | What it controls |
| :--- | :--- | :--- |
| `port` | `9122` | Localhost port |
| `publicBaseUrl` | `http://127.0.0.1:9122` | Public HTTPS URL for OAuth metadata |
| `allowedRoots` | `["~"]` | Folders file tools and commands can touch |
| `maxConcurrentAgyJobs` | `2` | Maximum simultaneous `agy` child processes |
| `agyTurnTimeoutMs` | `600000` | Per-turn `agy` timeout in ms (10 minutes) |
| `agyMaxMode` | `"accept-edits"` | Permission ceiling (`"plan"` or `"accept-edits"`) |
| `agySandbox` | `false` | Pass `--sandbox` to `agy` CLI (`true` for stricter isolation) |
| `sessionScope` | `"allowed_roots"` | `"allowed_roots"`, `"bridge_only"`, or `"all"` |
| `maxCommandTimeoutSeconds` | `900` | Max background command lifetime in seconds (`30` to `3600`) |
| `maxConcurrentCommandJobs` | `2` | Maximum simultaneous background command jobs (`1` to `10`) |
| `allowUnsandboxedCommands` | `false` | Allow interpreters if `bwrap` is unavailable (`false` recommended) |
| `cfAccessTeam` | `""` | Cloudflare Access team subdomain |
| `cfAccessAud` | `""` | Cloudflare Access Application AUD tag for `/authorize` |
| `allowedRedirectUris` | Gemini + localhost | Allowed OAuth redirect URI patterns |

</details>

## Requirements

- Node.js 20 or newer (CI runs on 22 and 24)
- `git` (for `install.sh` and `agyhub update`)
- Google Antigravity CLI (`agy`), only needed if you use the `agy_*` tools
- Free Cloudflare account + `cloudflared`, only needed if connecting from Gemini Web/Mobile

## Development

```bash
npm run build
npm test
```

## License

[MIT](LICENSE)
