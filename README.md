# antigravity-mcp-hub (Antigravity MCP Bridge)

Lightweight, free, open-source (MIT), self-hosted **Streamable HTTP MCP bridge** that connects **Gemini Web/Mobile** (Connected Apps), **Gemini CLI**, **Gemini API / ADK**, and other MCP clients to your local **Google Antigravity (`agy`)** CLI sessions and **Linux desktop**.

- **Zero AI cost to run:** Just one small Node.js process (~40 MB RAM) with 3 runtime dependencies (`@modelcontextprotocol/sdk`, `zod`, `jose`).
- **Modifiable yet safe:** Lets your agent freely modify files and run dev tools across your home directory (`~`) and `/tmp`, while system directories (`/etc`, `/usr`) stay read-only under `bwrap` and sensitive credential folders (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.cloudflared`, SOPS keys, bridge secrets, `.env*`) stay hidden and blocked.
- **No paid IdP needed:** Built-in **OAuth 2.1 + PKCE (`S256`) + Dynamic Client Registration** where `/authorize` sits behind **Cloudflare Access MFA**, plus revocable static Bearer tokens for CLI/API clients.

## Architecture

```mermaid
flowchart LR
  subgraph Clients["MCP Clients"]
    GW["Gemini Web / Mobile<br/>(Connected Apps)"]
    CLI["Gemini CLI / API / Scripts"]
  end

  subgraph Edge["Cloudflare (Free Tier)"]
    CFA["Cloudflare Access MFA<br/>(path: /authorize only)"]
    TUN["Cloudflare Tunnel"]
  end

  subgraph Local["Your Linux Machine (127.0.0.1:9122)"]
    SRV["agy-mcp-bridge<br/>(Streamable HTTP /mcp)"]
    AGY["Antigravity CLI (agy)<br/>(max 2 concurrent jobs)"]
    DESK["Desktop Engine<br/>(bwrap: writable ~ & /tmp,<br/>hidden secret dirs)"]
  end

  GW -->|"1. Browser OAuth /authorize"| CFA --> TUN --> SRV
  GW -->|"2. POST /token & /mcp (JWT)"| TUN
  CLI -->|"POST /mcp (Bearer)"| TUN
  SRV --> AGY
  SRV --> DESK
```

## Prerequisites

- **Node.js `>=20`** (tested on Node 22 & 24)
- **Linux** (recommended with `bubblewrap` / `/usr/bin/bwrap` for OS-level secret hiding; falls back fail-closed to a strict command allowlist if `bwrap` user namespaces are unavailable)
- **[Google Antigravity CLI (`agy`)](https://antigravity.google)** signed in locally (only needed for the 6 `agy_*` tools)
- **Cloudflare account + domain** with **Cloudflare Tunnel (`cloudflared`)** & **Cloudflare Access** (Free tier) if connecting from cloud clients like `gemini.google.com`

## Install

### Option 1: Install globally directly from GitHub
```bash
npm install -g github:dakshagrawa/antigravity-mcp-hub
```

### Option 2: Clone and build from source
```bash
git clone https://github.com/dakshagrawa/antigravity-mcp-hub.git
cd antigravity-mcp-hub
npm install
npm run build
npm link   # optional: puts `agy-mcp-bridge` in your PATH
```

## Quick Start

1. **Initialize configuration** (stored privately in `~/.config/agy-mcp-bridge/config.json` with `0600` permissions):
   ```bash
   agy-mcp-bridge init \
     --public-url https://agy.yourdomain.com \
     --cf-team your-team-name \
     --cf-aud YOUR_CLOUDFLARE_ACCESS_AUD_TAG
   ```
   *(See [docs/SETUP.md](docs/SETUP.md) for the exact step-by-step Cloudflare DNS, Tunnel, and Access setup.)*

2. **Install & start as a lightweight background service (Linux `systemd --user`):**
   ```bash
   agy-mcp-bridge install-service
   systemctl --user daemon-reload
   systemctl --user enable --now agy-mcp-bridge.service
   agy-mcp-bridge-ctl status
   ```

3. **Connect Gemini Web / Mobile (`gemini.google.com`):**
   - Go to **Settings** → **Connected Apps** → **Add a custom app**
   - Name it: **`Antigravity MCP Bridge`**
   - Paste: **`https://agy.yourdomain.com/mcp`**
   - Complete your Cloudflare Access sign-in and click **Allow**
   - In any chat, type `@` and select your app to call its tools.

4. **Connect Gemini CLI, scripts, or Hermes (Bearer token):**
   ```bash
   agy-mcp-bridge token create my-cli
   ```
   *(The token is printed once; only its SHA-256 hash is stored in `~/.config/agy-mcp-bridge/tokens.json`.)*

## All 12 MCP Tools

### Antigravity (`agy`) Orchestration Tools (6)
| Tool | Purpose |
| :--- | :--- |
| `agy_list_sessions` | List saved `agy` CLI sessions and currently running bridge jobs |
| `agy_start_session` | Start a new `agy` session in a folder under `allowedRoots` (hybrid sync wait up to `waitSeconds`, otherwise returns `status: "running"` with `jobId`) |
| `agy_send_message` | Send a follow-up prompt to an existing `agy` session by `conversationId` |
| `agy_get_job` | Poll status, streamed progress tail, and final output of a running/finished job |
| `agy_cancel_job` | Cleanly terminate a running `agy` job (`SIGTERM`, then `SIGKILL`) |
| `agy_read_session` | Read bounded recent output or transcript from an `agy` session |

### Desktop Tools (6)
| Tool | Purpose |
| :--- | :--- |
| `desktop_system_status` | Return CPU load, RAM, uptime, display session, sandbox status, and active `agy` jobs |
| `desktop_files_list` | List files/directories inside `allowedRoots` (automatically skips blocked secret paths) |
| `desktop_file_read` | Read a text file or line range inside `allowedRoots` (max 100 KB) |
| `desktop_file_write` | Create, overwrite, or apply targeted find/replace edits inside `allowedRoots` |
| `desktop_run_command` | Run commands with writable `allowedRoots` & `/tmp`, read-only OS root, stripped env, and hidden secret directories via `bwrap` |
| `desktop_open` | Open an `http(s)://` URL or allowed local file on the desktop via `xdg-open` |

## Security Model

- **Localhost only:** Hard-coded to bind `127.0.0.1` (never `0.0.0.0`).
- **Owner-only OAuth 2.1:** `GET`/`POST /authorize` verifies `Cf-Access-Jwt-Assertion` against your Cloudflare Access JWKS (`issuer` + `audience`). `POST /register` enforces a strict `allowedRedirectUris` allowlist; PKCE `S256` is mandatory.
- **OS-level secret hiding (`bwrap`):** System root (`/`) is mounted read-only; `allowedRoots` (default `~`) and `/tmp` are writable; `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.cloudflared`, `~/.config/sops`, and `~/.config/agy-mcp-bridge` are overlaid with empty `--tmpfs` mounts; child environment variables are stripped of host tokens.
- **Symlink-safe path jail & denylist:** File tools resolve symlinks via `realpath` before checking `allowedRoots` and block `.env`, `.env.*`, `*.pem`, `*.key`, `.ssh`, `.gnupg`, `.aws`, `.cloudflared`, `.config/sops`, `.config/agy-mcp-bridge`, `/etc`, `/root`, `/proc`, and `/sys`.
- **Resource & permission ceilings:** Max `2` concurrent `agy` jobs by default, 10-minute turn timeout, `--dangerously-skip-permissions` is never exposed or passed, and remote callers cannot exceed `agyMaxMode` or toggle `agySandbox`.
- **Audit & instant kill-switch:** Every tool call is logged (without secrets/tokens) to `~/.local/state/agy-mcp-bridge/audit.jsonl`. Run `agy-mcp-bridge revoke-all` to immediately invalidate all Bearer, refresh, and active JWT access tokens.

## Configuration (`~/.config/agy-mcp-bridge/config.json`)

| Key | Default | Description |
| :--- | :--- | :--- |
| `port` | `9122` | Localhost port |
| `publicBaseUrl` | `http://127.0.0.1:9122` | Public HTTPS URL of your bridge |
| `allowedRoots` | `["~"]` | Directories accessible to file tools and commands |
| `maxConcurrentAgyJobs` | `2` | Cap on simultaneous `agy` child processes |
| `agyTurnTimeoutMs` | `600000` | Per-turn `agy` timeout in ms (10 min) |
| `agyMaxMode` | `"accept-edits"` | Ceiling mode (`"plan"` or `"accept-edits"`) |
| `agySandbox` | `false` | Whether to pass `--sandbox` to `agy` CLI (set `true` for stricter isolation) |
| `sessionScope` | `"allowed_roots"` | `"allowed_roots"`, `"bridge_only"`, or `"all"` |
| `cfAccessTeam` | `""` | Cloudflare Access team name (e.g. `myteam`) |
| `cfAccessAud` | `""` | Cloudflare Access App AUD tag protecting `/authorize` |
| `allowedRedirectUris` | Google Gemini + localhost | Allowed OAuth DCR redirect URI patterns |

## CLI Reference

```bash
agy-mcp-bridge init [options]       # Initialize or update config.json
agy-mcp-bridge start                # Run HTTP server on 127.0.0.1:<port>
agy-mcp-bridge token create [label] # Mint a revocable Bearer token
agy-mcp-bridge revoke-all           # Immediately revoke all tokens & sessions
agy-mcp-bridge install-service      # Write systemd --user unit & agy-mcp-bridge-ctl
agy-mcp-bridge-ctl start|stop|restart|status|logs
```

## Development

```bash
npm run build
npm test
```

## License

[MIT](LICENSE)
