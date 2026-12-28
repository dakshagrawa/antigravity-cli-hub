# Antigravity-CLI Hub
Lightweight, free, open-source (MIT), self-hosted **Streamable HTTP MCP bridge** (**`Antigravity CLI Bridge`** in Gemini) that connects **Gemini Web/Mobile** (Connected Apps), **Gemini CLI**, **Gemini API / ADK**, and other MCP clients to your local **Google Antigravity (`agy`)** CLI sessions and **Linux desktop**.

- **Zero AI cost to run:** Just one small Node.js process (~40 MB RAM) with 3 runtime dependencies (`@modelcontextprotocol/sdk`, `zod`, `jose`).
- **Modifiable yet safe:** Lets your agent freely modify files and run dev tools across your home directory (`~`) and `/tmp`, while system directories (`/etc`, `/usr`) stay read-only and sensitive credential folders (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.cloudflared`, SOPS keys, bridge secrets, `.env*`) stay hidden and blocked.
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
    SRV["agy-cli-hub<br/>(Streamable HTTP /mcp)"]
    AGY["Antigravity CLI (agy)<br/>(max 2 concurrent jobs)"]
    DESK["Desktop Engine<br/>(writable ~ & /tmp,<br/>hidden secret dirs)"]
  end

  GW -->|"1. Browser OAuth /authorize"| CFA --> TUN --> SRV
  GW -->|"2. POST /token & /mcp (JWT)"| TUN
  CLI -->|"POST /mcp (Bearer)"| TUN
  SRV --> AGY
  SRV --> DESK
```

## Quick Start (2 Commands)

Install directly from GitHub with `curl` *(uses `git` + `node`/`npm` ≥ 20 under the hood)* and run the guided setup wizard:

```bash
curl -fsSL https://raw.githubusercontent.com/dakshagrawa/antigravity-cli-hub/main/install.sh | bash
agy-cli-hub setup
```

*(Alternative via npm: `npm install -g github:dakshagrawa/antigravity-cli-hub && agy-cli-hub setup`)*

`agy-cli-hub setup` checks your environment, configures the bridge, optionally installs & starts the `systemd --user` background service, and gives you:
- **Local / CLI mode:** Ready-to-use `http://127.0.0.1:9122/mcp` endpoint + Bearer token (zero external tools required).
- **Gemini Web / Mobile mode:** Exact copy-paste **Cloudflare Tunnel** ingress snippet and **Connected Apps** instructions (only requires a free Cloudflare account + `cloudflared` to expose public HTTPS on your domain — see [docs/SETUP.md](docs/SETUP.md) for the full walkthrough).

> **Note on `bwrap` (Bubblewrap):** You do **not** need to install or configure it manually. If `bwrap` is already on your Linux system, `agy-cli-hub` uses it automatically behind the scenes to keep `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.cloudflared`, SOPS keys, and bridge config hidden while letting commands write freely to `~` and `/tmp`. If it's unavailable, `agy-cli-hub` automatically falls back to a strict allowlist of safe commands.

## Prerequisites

- **Node.js `>=20`** (tested on Node 22 & 24)
- **[Google Antigravity CLI (`agy`)](https://antigravity.google)** signed in locally (only needed for the 6 `agy_*` tools)
- **Optional (Gemini Web/Mobile only):** Free Cloudflare account + `cloudflared` + Cloudflare Access
- **Optional (automatic when present):** Linux `bubblewrap` (`bwrap`) for OS-level secret-directory hiding

### Install from Source (Alternative)
```bash
git clone https://github.com/dakshagrawa/antigravity-cli-hub.git
cd antigravity-cli-hub
npm install
npm run build
npm link   # puts `agy-cli-hub` in your PATH
```

## Connecting Gemini

- **Gemini Web / Mobile (`gemini.google.com`):**
  1. Go to **Settings** → **Connected Apps** → **Add a custom app**
  2. Name it: **`Antigravity CLI Bridge`**
  3. Paste: **`https://agy.yourdomain.com/mcp`**
  4. Sign in via Cloudflare Access and click **Allow**, then `@`-mention it in chat.
- **Gemini CLI / API / Scripts (Bearer token):**
  ```bash
  agy-cli-hub token create my-cli
  ```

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
| `desktop_run_command` | Run commands with writable `allowedRoots` & `/tmp`, read-only OS root, stripped env, and hidden secret directories (automatic `bwrap` or allowlist fallback) |
| `desktop_open` | Open an `http(s)://` URL or allowed local file on the desktop via `xdg-open` |

## Security

See **[SECURITY.md](SECURITY.md)** for the full security policy, vulnerability reporting via GitHub Security Advisories, and hardening guide. Key defaults:
- Hard-coded to bind `127.0.0.1` only.
- OAuth 2.1 + PKCE (`S256`) + Cloudflare Access MFA verification on `/authorize`, strict `redirect_uri` allowlist, anti-clickjacking headers (`X-Frame-Options: DENY`, strict `CSP`).
- Symlink-safe path jail + credential denylist + automatic `bwrap` secret-directory hiding.
- Max `2` concurrent `agy` jobs, 10-minute turn timeout, append-only `audit.jsonl`, and instant `agy-cli-hub revoke-all` kill-switch.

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
agy-cli-hub setup                   # Interactive guided setup wizard
agy-cli-hub update                  # Pull latest version, rebuild & restart service
agy-cli-hub init [options]          # Non-interactive config update
agy-cli-hub start                   # Run HTTP server on 127.0.0.1:<port>
agy-cli-hub token create [label]    # Mint a revocable Bearer token
agy-cli-hub revoke-all              # Immediately revoke all tokens & sessions
agy-cli-hub install-service         # Write systemd --user unit & agy-mcp-bridge-ctl
agy-mcp-bridge-ctl start|stop|restart|status|logs
```

*(Aliases `antigravity-cli-hub` and `agy-mcp-bridge` also point to the same CLI binary.)*

## Development

```bash
npm run build
npm test
```

## License

[MIT](LICENSE)
