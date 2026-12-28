# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `0.1.x` | Yes |

## Reporting a Vulnerability

Please **do not** open a public issue for security vulnerabilities.

Report issues privately using **[GitHub Security Advisories](https://github.com/dakshagrawa/antigravity-cli-hub/security/advisories/new)** on this repository. Include:
- Affected version and configuration (e.g., `bwrap` vs. `allowlist` mode, `agySandbox`, OAuth vs. Bearer token).
- Steps to reproduce or a minimal proof of concept.
- Potential impact.

You will receive a response as soon as possible, and a fix will be prioritized before public disclosure.

## Security Model & Known Boundaries

- **Localhost binding only:** The HTTP server is hard-coded to bind `127.0.0.1` (never `0.0.0.0`). Expose it externally only through an authenticated HTTPS tunnel such as Cloudflare Tunnel + Cloudflare Access.
- **OAuth 2.1 + PKCE (`S256`) & Cloudflare Access MFA:** `/authorize` requires a valid `Cf-Access-Jwt-Assertion` header verified against Cloudflare's JWKS when `cfAccessAud` is set, and serves anti-clickjacking headers (`X-Frame-Options: DENY`, strict `CSP`, `no-referrer`). Dynamic Client Registration (`POST /register`) enforces a strict `allowedRedirectUris` allowlist.
- **Command & path isolation:**
  - File tools resolve symlinks via `realpath` before checking `allowedRoots` and reject `.ssh`, `.gnupg`, `.aws`, `.cloudflared`, `.config/sops`, `.config/agy-mcp-bridge`, `.env`, `.env.*`, `*.pem`, `*.key`, `/etc`, `/root`, `/proc`, and `/sys`.
  - When `bwrap` (Bubblewrap) is available on Linux, `desktop_run_command` mounts `/` read-only, binds `allowedRoots` and `/tmp` writable, overlays secret directories (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.cloudflared`, `~/.config/sops`, `~/.config/agy-mcp-bridge`) with empty `--tmpfs` mounts, and clears host secret environment variables.
  - Note: project-level `.env` files inside `allowedRoots` are blocked by file tools and command-argument checks, not per-file `bwrap` tmpfs overlays.
  - If `bwrap` user namespaces are unavailable, `desktop_run_command` fails closed to an explicit argv allowlist (blocking shells and privileged/destructive commands).
- **Local-only ceilings:** Remote MCP callers cannot weaken `agyMaxMode`, toggle `agySandbox`, or pass `--dangerously-skip-permissions`.
- **Token storage & revocation:** Secrets are stored outside the repository in `~/.config/agy-mcp-bridge/` (`0700` dir, `0600` files); static Bearer tokens and refresh tokens are stored as SHA-256 hashes only. Run `agy-cli-hub revoke-all` to immediately invalidate all active Bearer, refresh, and JWT access tokens (including tokens issued in the same second).
- **Audit logging:** Every tool call is appended to `~/.local/state/agy-mcp-bridge/audit.jsonl` without logging raw tokens or secrets.

## Recommended Hardening

- Always set `cfAccessTeam` and `cfAccessAud` before exposing the bridge to the public internet.
- Limit `allowedRoots` to dedicated project directories if you do not need full home-directory access.
- Set `"agySandbox": true` in `~/.config/agy-mcp-bridge/config.json` if you want stricter sandboxing on `agy` CLI invocations.
- Keep dependencies updated (`npm ci`, Dependabot enabled).
