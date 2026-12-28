# Detailed Setup Guide (`antigravity-cli-hub` / Antigravity CLI Bridge)

This guide walks through exposing `agy-cli-hub` at `https://agy.yourdomain.com/mcp` for **$0/month** using Cloudflare's free tier (Tunnel + Access MFA).

## 1. Install `agy-cli-hub`

**One-line install & setup (`curl` — recommended):**

```bash
curl -fsSL https://raw.githubusercontent.com/dakshagrawa/antigravity-cli-hub/main/install.sh | bash
```

*(Installs into `~/.local/share/antigravity-cli-hub`, symlinks `~/.local/bin/agy-cli-hub`, and launches `agy-cli-hub setup` automatically. Pass `AGY_SKIP_SETUP=1` to skip launching setup.)*

**Or install with `npm`:**

```bash
npm install -g github:dakshagrawa/antigravity-cli-hub
agy-cli-hub setup
```

**Or build from source:**

```bash
git clone https://github.com/dakshagrawa/antigravity-cli-hub.git
cd antigravity-cli-hub
npm install && npm run build && npm link
agy-cli-hub setup
```

*(Run `agy-cli-hub update` anytime to pull the latest version, rebuild, and restart the service.)*

## 2. Create a Cloudflare Tunnel (if you don't already have one)

```bash
cloudflared tunnel login
cloudflared tunnel create my-agy-bridge
cloudflared tunnel route dns my-agy-bridge agy.yourdomain.com
```

Add these two ingress rules to your `cloudflared` config **before** the catch-all `http_status:404` rule (replace `<AUD_TAG>` and `<YOUR_TEAM>` after Step 3):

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

Why path-scope `/authorize`?
- **Your browser** visits `/authorize` once to sign in with Cloudflare Access MFA and click **Allow**.
- **Google's servers** call `/.well-known/*`, `/register`, `/token`, and `/mcp` directly using OAuth 2.1 tokens without hitting an interactive HTML login wall.

## 3. Create the Cloudflare Access Application

1. Open **Cloudflare Zero Trust Dashboard** → **Access** → **Applications** → **Add an application** → **Self-hosted**.
2. Set **Application domain** to `agy.yourdomain.com` and **Path** to `authorize`.
3. Add an **Allow** policy limited to your own email address (e.g. `you@example.com`).
4. Copy the generated **Application Audience (AUD) Tag** and your **Team name** (the subdomain before `.cloudflareaccess.com`).

## 4. Initialize & Start the Bridge

Run the guided wizard:

```bash
agy-cli-hub setup
```

Or configure non-interactively:

```bash
agy-cli-hub init \
  --public-url https://agy.yourdomain.com \
  --cf-team <YOUR_TEAM> \
  --cf-aud <AUD_TAG>

agy-cli-hub install-service
systemctl --user daemon-reload
systemctl --user enable --now agy-mcp-bridge.service
```

Restart `cloudflared` so it loads the new ingress rules.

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
TOKEN="$(agy-cli-hub token create verify-tmp)"
curl -sS -X POST https://agy.yourdomain.com/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# Revoke when done testing (or anytime)
agy-cli-hub revoke-all
```

## 7. Connect Gemini Web / Mobile

1. Open **gemini.google.com** → **Settings** → **Connected Apps** → **Add a custom app**.
2. Name it: **`Antigravity CLI Bridge`**
3. Enter: **`https://agy.yourdomain.com/mcp`**
4. Sign in with Cloudflare Access and click **Allow**.
5. Mention your app with `@` in chat.

## Troubleshooting

- **Bridge won't start:** Check `agy-mcp-bridge-ctl logs`.
- **Want stricter `agy` isolation?** Run `agy-cli-hub init --agy-sandbox` and `agy-mcp-bridge-ctl restart`.
- **`desktop_run_command` shows `"sandboxMode": "allowlist"`:** Your kernel/container blocks `bwrap` user namespaces; install/enable unprivileged user namespaces if you want full `bwrap` isolation across arbitrary binaries.
- **Need to allow another OAuth client redirect URI?** Edit `allowedRedirectUris` in `~/.config/agy-mcp-bridge/config.json` and restart.
