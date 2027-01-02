# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `0.2.x` | Yes |
| `< 0.2.0` | No |

## Reporting a Vulnerability

Please **do not** open a public issue for security vulnerabilities.

Report issues privately using **[GitHub Security Advisories](https://github.com/dakshagrawa/antigravity-cli-hub/security/advisories/new)** on this repository. Include:
- Affected version and configuration (e.g., `bwrap` vs. `allowlist` mode, `agySandbox`, OAuth vs. Bearer token).
- Steps to reproduce or a minimal proof of concept.
- Potential impact.

You will receive a response as soon as possible, and a fix will be prioritized before public disclosure.

## Security Model & Known Boundaries

- **Localhost binding only:** The HTTP server is hard-coded to bind `127.0.0.1` (never `0.0.0.0`). Expose it externally only through an authenticated HTTPS tunnel such as Cloudflare Tunnel + Cloudflare Access.
- **Local Web UI hardening:** The optional local Web UI (`agyhub setup` / `agyhub ui`) binds exclusively to `127.0.0.1` on an ephemeral port (never exposed through the bridge port), authenticates every `/api/*` call with a per-session 32-byte `X-Agyhub-Token` stripped from the URL bar on load, rejects non-localhost `Host` and `Origin` headers, and serves `X-Frame-Options: DENY` and a strict `CSP`.
- **OAuth 2.1 + PKCE (`S256`) & Cloudflare Access MFA:** `/authorize` requires a valid `Cf-Access-Jwt-Assertion` header verified against Cloudflare's JWKS when `cfAccessAud` is set, and serves anti-clickjacking headers (`X-Frame-Options: DENY`, strict `CSP`, `no-referrer`). Dynamic Client Registration (`POST /register`) enforces a strict `allowedRedirectUris` allowlist.
- **Command & path isolation:**
  - File tools resolve symlinks via `realpath` before checking `allowedRoots` and reject `.ssh`, `.gnupg`, `.aws`, `.cloudflared`, `.config/sops`, `.config/agy-mcp-bridge`, `.env`, `.env.*`, `*.pem`, `*.key`, `/etc`, `/root`, `/proc`, and `/sys`.
  - Full filesystem and process isolation depends on `bwrap` (Bubblewrap). When `bwrap` is available on Linux, `desktop_run_command` uses a user-owned root tmpfs (remounted read-only with `--remount-ro /` so `/` and `/home` stay owned by your UID and non-writable), mounts system trees (`/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc`, `/opt`, `/var`, `/run`, `/sys`) read-only, mounts `--dev /dev`, `--proc /proc`, and writable `--tmpfs /dev/shm`, binds `/tmp` and `allowedRoots` writable, overlays secret directories (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.cloudflared`, `~/.config/sops`, `~/.config/agy-mcp-bridge`) with empty `--tmpfs` mounts, and clears host secret environment variables (allowing safe keys such as `HYPERFRAMES_BROWSER_PATH`).
  - Note: project-level `.env` files inside `allowedRoots` are blocked by file tools and command-argument checks, not per-file `bwrap` tmpfs overlays.
  - If `bwrap` user namespaces are unavailable, `desktop_run_command` falls back to a hardened argv allowlist that permits only basic inspection/file utilities and `git`, rejects dangerous flags (`find -exec`, `git -c`, mutating `git config`), bounds path arguments to `allowedRoots` and `/tmp`, and refuses general-purpose interpreters (`node`, `npm`, `npx`, `python3`, `pytest`, `uv`, `agy`, `gh`, `curl`). Setting `"allowUnsandboxedCommands": true` explicitly opts back into running those interpreters without `bwrap` filesystem isolation and should only be used if you accept that trade-off.
  - Background command jobs (`desktop_run_command` with `background: true`, `waitSeconds`, or `timeoutSeconds > 120`) run inside the exact same `bwrap`/allowlist guards with bounded concurrency (`maxConcurrentCommandJobs`), lifetime (`maxCommandTimeoutSeconds`), and stdout/stderr tail retention.
- **Local-only ceilings:** Remote MCP callers cannot weaken `agyMaxMode`, toggle `agySandbox`, or pass `--dangerously-skip-permissions`.
- **Token storage & revocation:** Secrets are stored outside the repository in `~/.config/agy-mcp-bridge/` (`0700` dir, `0600` files); static Bearer tokens and refresh tokens are stored as SHA-256 hashes only. Run `agyhub revoke-all` to immediately invalidate all active Bearer, refresh, and JWT access tokens (including tokens issued in the same second).
- **Audit logging:** Every tool call is appended to `~/.local/state/agy-mcp-bridge/audit.jsonl` without logging raw tokens or secrets.

## Recommended Hardening

- Always set `cfAccessTeam` and `cfAccessAud` before exposing the bridge to the public internet.
- Limit `allowedRoots` to dedicated project directories if you do not need full home-directory access.
- Set `"agySandbox": true` in `~/.config/agy-mcp-bridge/config.json` if you want stricter sandboxing on `agy` CLI invocations.
- Keep dependencies updated (`npm ci`, Dependabot enabled).
