# Detailed Setup Guide (`antigravity-cli-hub` / Antigravity-CLI Bridge)

This guide walks through exposing `agyhub` at `https://agy.yourdomain.com/mcp` for **$0/month** using Cloudflare's free tier (Tunnel + Access MFA).

## 1. Install `agyhub`

**One-line install & setup (`curl` — recommended):**

```bash
curl -fsSL https://raw.githubusercontent.com/dakshagrawa/antigravity-cli-hub/main/install.sh | bash
```

*(Installs into `~/.local/share/antigravity-cli-hub`, symlinks `~/.local/bin/agyhub`, and launches `agyhub setup` automatically. Pass `AGY_SKIP_SETUP=1` to skip launching setup.)*

**Or install with `npm`:**

```bash
npm install -g github:dakshagrawa/antigravity-cli-hub
agyhub setup
```

**Or build from source:**

```bash
git clone https://github.com/dakshagrawa/antigravity-cli-hub.git
cd antigravity-cli-hub
npm install && npm run build && npm link
agyhub setup
```

*(Run `agyhub update` anytime to pull the latest version, rebuild, and restart the service.)*

## 2. Configure a Cloudflare Tunnel

If you already have a Cloudflare Tunnel running on this machine, list your tunnels and route DNS to the existing one:

```bash
cloudflared tunnel list
cloudflared tunnel route dns <TUNNEL_NAME> agy.yourdomain.com
```

If you do not have a tunnel yet, create one first:

```bash
cloudflared tunnel login
cloudflared tunnel create my-agy-bridge
cloudflared tunnel route dns my-agy-bridge agy.yourdomain.com
```

### Check how your tunnel is managed

Before adding ingress rules, check whether `cloudflared` uses a local `config.yml` file or a dashboard-managed token (`--token`):

```bash
ps aux | grep -i cloudflared
systemctl --user list-units --all '*cloudflared*' '*tunnel*'
ls -la ~/.cloudflared/
```

- If you see `--config <path>` in `ps aux` or a `config.yml` inside `~/.cloudflared/` or `/etc/cloudflared/`, follow **Option A**.
- If you see `tunnel run --token ...`, your tunnel is managed in the Cloudflare dashboard. Follow **Option B**.

### Option A: Locally managed tunnel (`config.yml`)

1. Open your `cloudflared` config file. User installs usually store it at `~/.cloudflared/config.yml`; system services usually use `/etc/cloudflared/config.yml` (use `sudo nano` for `/etc/cloudflared/config.yml`). If `ps aux` showed a custom `--config` path, edit that file instead.

2. Keep your existing `tunnel:` and `credentials-file:` lines at the top. Add these two ingress rules under `ingress:` **above** the catch-all `- service: http_status:404` rule (fill in `<YOUR_TEAM>` and `<AUD_TAG>` after Step 3, where `<YOUR_TEAM>` is only the subdomain before `.cloudflareaccess.com`):

```yaml
ingress:
  - hostname: agy.yourdomain.com
    path: ^/authorize
    service: http://127.0.0.1:9122
    originRequest:
      httpHostHeader: agy.yourdomain.com
      access:
        required: true
        teamName: <YOUR_TEAM>
        audTag:
          - <AUD_TAG>
  - hostname: agy.yourdomain.com
    service: http://127.0.0.1:9122
    originRequest:
      httpHostHeader: agy.yourdomain.com
  - service: http_status:404
```

Rule order matters because `cloudflared` checks rules from top to bottom. Keep `path: ^/authorize` above the general `agy.yourdomain.com` rule, and keep both above `http_status:404`.

3. Validate the YAML and confirm the `/authorize` route matches. Pass `--config <CONFIG_PATH>` explicitly; running `ingress validate` without `--config` when the file is not in the default path causes `cloudflared` to hang waiting for JSON on stdin (press `Ctrl+C` to exit):

```bash
cloudflared tunnel --config <CONFIG_PATH> ingress validate
cloudflared tunnel --config <CONFIG_PATH> ingress rule https://agy.yourdomain.com/authorize
```

Use `sudo` if your config file is in `/etc/cloudflared/config.yml`.

4. Restart `cloudflared` after pasting `<YOUR_TEAM>` and `<AUD_TAG>` from Step 3:

```bash
# System service
sudo systemctl restart cloudflared

# User service (replace with your custom unit name if systemctl --user list-units showed one)
systemctl --user restart cloudflared
```

### Option B: Dashboard-managed tunnel (`--token`)

You do not need a local `config.yml` or a manual tunnel restart.

1. In the Cloudflare dashboard, open **Networking -> Tunnels**, select your tunnel, and open the **Routes** (or **Public Hostname**) tab.
2. Add the protected `/authorize` route:
   - Subdomain: `agy`, Domain: `yourdomain.com`, Path: `authorize`
   - Service: `HTTP` pointing to `127.0.0.1:9122`
   - Under **Additional application settings -> HTTP**, set **HTTP Host Header** to `agy.yourdomain.com`.
   - Under **Additional application settings -> Access**, enable **Protect with Access** and enter your AUD tag from Step 3.
3. Add the general MCP route:
   - Subdomain: `agy`, Domain: `yourdomain.com`, Path: leave blank
   - Service: `HTTP` pointing to `127.0.0.1:9122`
   - Under **Additional application settings -> HTTP**, set **HTTP Host Header** to `agy.yourdomain.com`, and leave **Protect with Access** turned off.

### Why path-scope `/authorize`?
- Your browser visits `/authorize` once to sign in with Cloudflare Access MFA and click **Allow**.
- Google's servers call `/.well-known/*`, `/register`, `/token`, and `/mcp` directly using OAuth 2.1 tokens instead of hitting an interactive login page.

## 3. Create the Cloudflare Access Application and Find the AUD Tag

1. Open the Cloudflare Zero Trust dashboard (`one.dash.cloudflare.com`) and select your account.
2. In the left sidebar, go to **Zero Trust -> Access controls -> Applications -> Add an application -> Self-hosted**.
3. Set **Application domain** to `agy.yourdomain.com` and **Path** to `authorize`.
4. Add an **Allow** policy limited to your own email address (for example, `you@example.com`), then save the application.
5. Copy your **Application Audience (AUD) Tag**:
   - From **Access controls -> Applications**, open the new application (click the app name, or click the three dots on the right and choose **Configure**).
   - At the top of the page, switch from **Application details** to the **Additional settings** tab.
   - Select **AUD tag** and copy the **Application Audience (AUD) Tag**.
   - Make sure you copy the 64-character hex string with no dashes. The shorter dashed **App UID** shown in Access authentication logs will not work.
6. Note your **Team name**: use only the subdomain before `.cloudflareaccess.com` (for example, `myteam`, **not** `myteam.cloudflareaccess.com`). Entering the full domain breaks JWT validation in both `cloudflared` and `agyhub`.

## 4. Initialize & Start the Bridge

Run the guided wizard:

```bash
agyhub setup
```

By default, `agyhub setup` launches a localhost-only Web UI (`127.0.0.1` on an ephemeral port with a one-time session token) and opens it in your browser. If you are over SSH or on a headless machine without a graphical browser, if launching the browser fails, or if you pass `agyhub setup --cli`, it falls back automatically to the terminal setup wizard. You can also pass `--no-open` (print the local URL without auto-opening) or `--ui-port <port>`.

Both the Web UI and terminal wizard automatically strip `.cloudflareaccess.com` (and any `https://` prefix or trailing slash) from your team name, validate that your AUD tag is a 64-character hex string (warning if you pasted a shorter dashed App UID from logs), detect whether `cloudflared` runs with a local `config.yml` or a dashboard-managed `--token`, show tailored next steps, and check local `/healthz` once started. If you enable the systemd service option during setup, it installs and starts `agy-mcp-bridge.service` automatically, so you do not need to run `install-service` separately.

To reopen the local Web UI later for live health/doctor checks, `systemd --user` start/stop/restart controls, `journalctl` logs, settings, or Bearer token management:

```bash
agyhub ui                         # Opens Status & Doctor tab (aliases: web, dashboard)
agyhub ui --tab settings          # Open directly on setup, status, settings, or tokens
agyhub settings --ui              # Shortcut to open Settings in the Web UI
```

Or configure non-interactively (the separate install-service and systemctl commands below are only needed when using init instead of setup):

```bash
agyhub init \
  --public-url https://agy.yourdomain.com \
  --cf-team <YOUR_TEAM> \
  --cf-aud <AUD_TAG>

agyhub install-service
systemctl --user daemon-reload
systemctl --user enable --now agy-mcp-bridge.service
```

If you use a locally managed tunnel (Option A in Step 2), update config.yml with your team subdomain and AUD tag, then restart cloudflared. Dashboard-managed tunnels (Option B) apply changes automatically.

## 5. Verify Endpoints

```bash
# Health check
curl -sS https://agy.yourdomain.com/healthz
# -> {"ok":true,"service":"agy-mcp-bridge"}

# OAuth metadata
curl -sS https://agy.yourdomain.com/.well-known/oauth-protected-resource
curl -sS https://agy.yourdomain.com/.well-known/oauth-authorization-server

# /authorize should redirect (302) to Cloudflare Access login
curl -sSI https://agy.yourdomain.com/authorize | grep -iE '^(HTTP/|location:)'

# /mcp without auth should return 401 with WWW-Authenticate
curl -sSI -X POST https://agy.yourdomain.com/mcp | grep -iE '^(HTTP/|www-authenticate:)'
```

## 6. Test with a Bearer Token or MCP Inspector

```bash
TOKEN="$(agyhub token create verify-tmp)"
curl -sS -X POST https://agy.yourdomain.com/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# Revoke when done testing (or anytime)
agyhub revoke-all
```

## 7. Connect Gemini Web / Mobile

1. Open **gemini.google.com** -> **Settings** -> **Connected Apps** -> **Add a custom app**.
2. Name it: **`Antigravity-CLI Bridge`**
3. Enter: **`https://agy.yourdomain.com/mcp`**
4. Sign in with Cloudflare Access and click **Allow**.
5. Mention your app with `@` in chat.

## Troubleshooting

- **Bridge won't start:** Check `agy-mcp-bridge-ctl logs`.
- **Want stricter `agy` isolation?** Run `agyhub init --agy-sandbox` and `agy-mcp-bridge-ctl restart`.
- **Pass non-secret env vars to the systemd service?** Put `KEY=value` lines (for example `HYPERFRAMES_BROWSER_PATH=/usr/bin/chromium`) in `~/.config/agyhub/env` and restart `agy-mcp-bridge.service`. The generated unit includes `EnvironmentFile=-%h/.config/agyhub/env`, so missing files do not fail startup. Only allowlisted non-secret keys are forwarded into `bwrap` or sandboxed commands; secret-like keys (`*TOKEN*`, `*SECRET*`, `*KEY*`, `*PASSWORD*`, `*CREDENTIAL*`, `*AUTH*`) are never forwarded.
- **`desktop_run_command` shows `"sandboxMode": "allowlist"`:** Your kernel/container blocks `bwrap` user namespaces; install/enable unprivileged user namespaces if you want full `bwrap` isolation across arbitrary binaries.
- **Need to allow another OAuth client redirect URI?** Edit `allowedRedirectUris` in `~/.config/agy-mcp-bridge/config.json` and restart.
