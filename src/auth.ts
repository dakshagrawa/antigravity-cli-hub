import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { createRemoteJWKSet, jwtVerify, SignJWT } from "jose";
import { type BridgeConfig, writePrivateFile } from "./config.js";

export interface AuthIdentity {
  authType: "oauth" | "bearer";
  clientId: string;
  subject: string;
}

interface StoredToken {
  id: string;
  label: string;
  hash: string;
  createdAt: string;
}

interface RegisteredClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  created_at: number;
}

interface StoredRefreshToken {
  hash: string;
  clientId: string;
  subject: string;
  createdAt: number;
  expiresAt: number;
}

interface OAuthState {
  clients: RegisteredClient[];
  refreshTokens: StoredRefreshToken[];
  revokedBefore: number;
}

interface PendingAuthCode {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  subject: string;
  expiresAt: number;
}

interface PendingConsent {
  nonce: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  subject: string;
  expiresAt: number;
}

const MAX_CLIENTS = 20;
const ACCESS_TOKEN_TTL_SEC = 3600;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AUTH_CODE_TTL_MS = 60 * 1000;
const CONSENT_TTL_MS = 10 * 60 * 1000;

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function sha256Base64Url(value: string): string {
  return crypto.createHash("sha256").update(value).digest("base64url");
}

function safeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function matchesRedirectPattern(uri: string, pattern: string): boolean {
  if (uri === pattern) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^\\s]*");
  return new RegExp(`^${escaped}$`).test(uri);
}

function isAllowedRedirectUri(uri: string, patterns: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  if (
    parsed.protocol === "http:" &&
    parsed.hostname !== "127.0.0.1" &&
    parsed.hostname !== "localhost"
  ) {
    return false;
  }
  return patterns.some((p) => matchesRedirectPattern(uri, p));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, maxBytes = 65_536): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error("Request body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseFormOrJson(contentType: string | undefined, raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  if (contentType?.includes("application/json")) {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  }
  const params = new URLSearchParams(raw);
  const out: Record<string, unknown> = {};
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

export class AuthManager {
  private readonly config: BridgeConfig;
  private readonly secretKey: Uint8Array;
  private readonly tokensPath: string;
  private readonly oauthStatePath: string;
  private readonly authCodes = new Map<string, PendingAuthCode>();
  private readonly consents = new Map<string, PendingConsent>();
  private readonly customVerifyCfAccess?: (jwt: string) => Promise<{ email: string }>;
  private cfJwks: ReturnType<typeof createRemoteJWKSet> | null = null;
  private registerTimestamps: number[] = [];

  constructor(
    config: BridgeConfig,
    opts?: { verifyCfAccessJwt?: (jwt: string) => Promise<{ email: string }> },
  ) {
    this.config = config;
    this.tokensPath = path.join(config.configDir, "tokens.json");
    this.oauthStatePath = path.join(config.stateDir, "oauth.json");
    this.customVerifyCfAccess = opts?.verifyCfAccessJwt;

    const secretPath = path.join(config.configDir, "oauth-secret.key");
    if (fs.existsSync(secretPath)) {
      const hex = fs.readFileSync(secretPath, "utf8").trim();
      this.secretKey = new Uint8Array(Buffer.from(hex, "hex"));
    } else {
      const buf = crypto.randomBytes(32);
      writePrivateFile(secretPath, buf.toString("hex") + "\n");
      this.secretKey = new Uint8Array(buf);
    }
  }

  private loadTokens(): StoredToken[] {
    if (!fs.existsSync(this.tokensPath)) return [];
    return JSON.parse(fs.readFileSync(this.tokensPath, "utf8")) as StoredToken[];
  }

  private saveTokens(tokens: StoredToken[]): void {
    writePrivateFile(this.tokensPath, JSON.stringify(tokens, null, 2) + "\n");
  }

  private loadOAuthState(): OAuthState {
    if (!fs.existsSync(this.oauthStatePath)) {
      return { clients: [], refreshTokens: [], revokedBefore: 0 };
    }
    return JSON.parse(fs.readFileSync(this.oauthStatePath, "utf8")) as OAuthState;
  }

  private saveOAuthState(state: OAuthState): void {
    writePrivateFile(this.oauthStatePath, JSON.stringify(state, null, 2) + "\n");
  }

  createBearerToken(label = "cli"): string {
    const token = `agy_${crypto.randomBytes(32).toString("base64url")}`;
    const tokens = this.loadTokens();
    tokens.push({
      id: crypto.randomUUID(),
      label,
      hash: sha256Hex(token),
      createdAt: new Date().toISOString(),
    });
    this.saveTokens(tokens);
    return token;
  }

  listTokens(): Array<{ id: string; label: string; createdAt: string }> {
    return this.loadTokens().map(({ id, label, createdAt }) => ({ id, label, createdAt }));
  }

  revokeToken(idOrLabel: string): boolean {
    const tokens = this.loadTokens();
    const filtered = tokens.filter((t) => t.id !== idOrLabel && t.label !== idOrLabel);
    if (filtered.length === tokens.length) return false;
    this.saveTokens(filtered);
    return true;
  }

  revokeAll(): void {
    this.saveTokens([]);
    const state = this.loadOAuthState();
    state.refreshTokens = [];
    state.revokedBefore = Math.floor(Date.now() / 1000);
    this.saveOAuthState(state);
    this.authCodes.clear();
    this.consents.clear();
  }

  private async verifyCfAccess(req: IncomingMessage): Promise<{ email: string } | null> {
    if (!this.config.cfAccessAud) {
      return { email: "local-owner" };
    }
    const jwt = req.headers["cf-access-jwt-assertion"];
    if (typeof jwt !== "string" || !jwt) return null;

    if (this.customVerifyCfAccess) {
      try {
        return await this.customVerifyCfAccess(jwt);
      } catch {
        return null;
      }
    }

    try {
      if (!this.cfJwks) {
        this.cfJwks = createRemoteJWKSet(
          new URL(`https://${this.config.cfAccessTeam}.cloudflareaccess.com/cdn-cgi/access/certs`),
        );
      }
      const { payload } = await jwtVerify(jwt, this.cfJwks, {
        issuer: `https://${this.config.cfAccessTeam}.cloudflareaccess.com`,
        audience: this.config.cfAccessAud,
      });
      const email = typeof payload.email === "string" ? payload.email : "owner";
      return { email };
    } catch {
      return null;
    }
  }

  async authenticateRequest(req: IncomingMessage): Promise<AuthIdentity | null> {
    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) return null;
    const token = header.slice("Bearer ".length).trim();
    if (!token) return null;

    // 1. Check static bearer tokens
    const candidateHash = sha256Hex(token);
    for (const stored of this.loadTokens()) {
      if (safeEqualString(candidateHash, stored.hash)) {
        return { authType: "bearer", clientId: stored.label, subject: "owner" };
      }
    }

    // 2. Check signed OAuth HS256 JWT
    try {
      const { payload } = await jwtVerify(token, this.secretKey, {
        issuer: this.config.publicBaseUrl,
        audience: `${this.config.publicBaseUrl}/mcp`,
        algorithms: ["HS256"],
      });
      const state = this.loadOAuthState();
      if (typeof payload.iat === "number" && payload.iat <= state.revokedBefore) {
        return null;
      }
      return {
        authType: "oauth",
        clientId: typeof payload.client_id === "string" ? payload.client_id : "unknown",
        subject: typeof payload.sub === "string" ? payload.sub : "owner",
      };
    } catch {
      return null;
    }
  }

  private async issueTokens(clientId: string, subject: string): Promise<{
    access_token: string;
    token_type: "Bearer";
    expires_in: number;
    refresh_token: string;
  }> {
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = await new SignJWT({ client_id: clientId })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(this.config.publicBaseUrl)
      .setAudience(`${this.config.publicBaseUrl}/mcp`)
      .setSubject(subject)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + ACCESS_TOKEN_TTL_SEC)
      .sign(this.secretKey);

    const refreshToken = `agyr_${crypto.randomBytes(32).toString("base64url")}`;
    const state = this.loadOAuthState();
    const nowMs = Date.now();
    state.refreshTokens = state.refreshTokens.filter((t) => t.expiresAt > nowMs);
    state.refreshTokens.push({
      hash: sha256Hex(refreshToken),
      clientId,
      subject,
      createdAt: nowMs,
      expiresAt: nowMs + REFRESH_TOKEN_TTL_MS,
    });
    this.saveOAuthState(state);

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
    };
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", this.config.publicBaseUrl);
    const p = url.pathname;
    const method = req.method ?? "GET";

    if (
      (method === "GET" || method === "HEAD") &&
      (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp")
    ) {
      const payload = JSON.stringify({
        resource: `${this.config.publicBaseUrl}/mcp`,
        authorization_servers: [this.config.publicBaseUrl],
        bearer_methods_supported: ["header"],
      });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(method === "HEAD" ? undefined : payload);
      return true;
    }

    if ((method === "GET" || method === "HEAD") && p === "/.well-known/oauth-authorization-server") {
      const base = this.config.publicBaseUrl;
      const payload = JSON.stringify({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        revocation_endpoint: `${base}/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(method === "HEAD" ? undefined : payload);
      return true;
    }

    if (method === "POST" && p === "/register") {
      const now = Date.now();
      this.registerTimestamps = this.registerTimestamps.filter((t) => now - t < 60_000);
      if (this.registerTimestamps.length >= 20) {
        sendJson(res, 429, { error: "rate_limited", error_description: "Too many registrations" });
        return true;
      }
      this.registerTimestamps.push(now);

      let body: Record<string, unknown>;
      try {
        body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { error: "invalid_client_metadata", error_description: "Invalid JSON" });
        return true;
      }
      const uris = body.redirect_uris;
      if (!Array.isArray(uris) || uris.length === 0 || uris.some((u) => typeof u !== "string")) {
        sendJson(res, 400, {
          error: "invalid_redirect_uri",
          error_description: "redirect_uris must be a non-empty array of strings",
        });
        return true;
      }
      for (const uri of uris) {
        if (!isAllowedRedirectUri(uri, this.config.allowedRedirectUris)) {
          sendJson(res, 400, {
            error: "invalid_redirect_uri",
            error_description: `Redirect URI not in allowedRedirectUris: ${uri}`,
          });
          return true;
        }
      }

      const client: RegisteredClient = {
        client_id: `mcp_${crypto.randomBytes(12).toString("base64url")}`,
        client_name: typeof body.client_name === "string" ? body.client_name.slice(0, 100) : "MCP Client",
        redirect_uris: uris as string[],
        created_at: now,
      };
      const state = this.loadOAuthState();
      state.clients.push(client);
      if (state.clients.length > MAX_CLIENTS) {
        state.clients = state.clients.slice(state.clients.length - MAX_CLIENTS);
      }
      this.saveOAuthState(state);

      sendJson(res, 201, {
        client_id: client.client_id,
        client_name: client.client_name,
        redirect_uris: client.redirect_uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
      return true;
    }

    if (p === "/authorize" && method === "GET") {
      const cfUser = await this.verifyCfAccess(req);
      if (!cfUser) {
        sendJson(res, 401, { error: "access_denied", error_description: "Missing or invalid Cloudflare Access JWT" });
        return true;
      }

      const clientId = url.searchParams.get("client_id") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const responseType = url.searchParams.get("response_type") ?? "";
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
      const stateParam = url.searchParams.get("state") ?? "";

      if (responseType !== "code") {
        sendJson(res, 400, { error: "unsupported_response_type" });
        return true;
      }
      if (!codeChallenge || codeChallengeMethod !== "S256") {
        sendJson(res, 400, { error: "invalid_request", error_description: "PKCE S256 required" });
        return true;
      }

      const state = this.loadOAuthState();
      const client = state.clients.find((c) => c.client_id === clientId);
      if (!client || !client.redirect_uris.includes(redirectUri)) {
        sendJson(res, 400, { error: "invalid_client", error_description: "Unknown client_id or redirect_uri" });
        return true;
      }

      const nonce = crypto.randomBytes(24).toString("base64url");
      this.consents.set(nonce, {
        nonce,
        clientId: client.client_id,
        clientName: client.client_name,
        redirectUri,
        codeChallenge,
        state: stateParam,
        subject: cfUser.email,
        expiresAt: Date.now() + CONSENT_TTL_MS,
      });

      const html = `<!doctype html><html><head><meta charset="utf-8"><title>Authorize Antigravity-CLI Bridge</title>
<style>body{font-family:system-ui,sans-serif;max-width:440px;margin:4rem auto;padding:1.5rem;border:1px solid #ddd;border-radius:12px}button{padding:.6rem 1.2rem;border-radius:8px;border:0;font-weight:600;cursor:pointer}.ok{background:#111;color:#fff;margin-right:.5rem}.no{background:#eee;color:#111}</style></head>
<body><h2>Authorize Access</h2>
<p>Signed in as <strong>${escapeHtml(cfUser.email)}</strong></p>
<p><strong>${escapeHtml(client.client_name)}</strong> requests access to <strong>Antigravity-CLI Bridge</strong>.</p>
<p style="font-size:.85rem;color:#555">Redirect: <code>${escapeHtml(redirectUri)}</code></p>
<form method="post" action="/authorize">
<input type="hidden" name="nonce" value="${escapeHtml(nonce)}">
<button class="ok" type="submit" name="decision" value="allow">Allow</button>
<button class="no" type="submit" name="decision" value="deny">Deny</button>
</form></body></html>`;
      console.log(
        `[oauth] GET /authorize client=${client.client_id} redirectOrigin=${new URL(redirectUri).origin} consents=${this.consents.size}`,
      );
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      });
      res.end(html);
      return true;
    }

    if (p === "/authorize" && method === "POST") {
      const cfUser = await this.verifyCfAccess(req);
      if (!cfUser) {
        sendJson(res, 401, { error: "access_denied", error_description: "Missing or invalid Cloudflare Access JWT" });
        return true;
      }
      const raw = await readBody(req);
      const body = parseFormOrJson(req.headers["content-type"], raw);
      const nonce = typeof body.nonce === "string" ? body.nonce : "";
      const decision = typeof body.decision === "string" ? body.decision : "deny";

      const consent = this.consents.get(nonce);
      const found = Boolean(consent);
      const expired = Boolean(consent && consent.expiresAt < Date.now());
      console.log(
        `[oauth] POST /authorize ct=${req.headers["content-type"] ?? "none"} rawLen=${raw.length} hasNonce=${Boolean(nonce)} found=${found} expired=${expired} decision=${decision} pending=${this.consents.size}`,
      );
      this.consents.delete(nonce);
      if (!consent || expired) {
        sendJson(res, 400, { error: "invalid_request", error_description: "Expired or invalid consent nonce" });
        return true;
      }

      const target = new URL(consent.redirectUri);
      if (decision !== "allow") {
        target.searchParams.set("error", "access_denied");
        if (consent.state) target.searchParams.set("state", consent.state);
        res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store" });
        res.end();
        return true;
      }

      const code = crypto.randomBytes(24).toString("base64url");
      this.authCodes.set(code, {
        code,
        clientId: consent.clientId,
        redirectUri: consent.redirectUri,
        codeChallenge: consent.codeChallenge,
        subject: consent.subject,
        expiresAt: Date.now() + AUTH_CODE_TTL_MS,
      });

      target.searchParams.set("code", code);
      if (consent.state) target.searchParams.set("state", consent.state);
      res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store" });
      res.end();
      return true;
    }

    if (p === "/token" && method === "POST") {
      let body: Record<string, unknown>;
      try {
        body = parseFormOrJson(req.headers["content-type"], await readBody(req));
      } catch {
        sendJson(res, 400, { error: "invalid_request" });
        return true;
      }

      const grantType = typeof body.grant_type === "string" ? body.grant_type : "";
      if (grantType === "authorization_code") {
        const code = typeof body.code === "string" ? body.code : "";
        const clientId = typeof body.client_id === "string" ? body.client_id : "";
        const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";
        const codeVerifier = typeof body.code_verifier === "string" ? body.code_verifier : "";

        const pending = this.authCodes.get(code);
        this.authCodes.delete(code);
        if (!pending || pending.expiresAt < Date.now()) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid or expired code" });
          return true;
        }
        if (pending.clientId !== clientId || pending.redirectUri !== redirectUri) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Client or redirect_uri mismatch" });
          return true;
        }
        const computed = sha256Base64Url(codeVerifier);
        if (!codeVerifier || !safeEqualString(computed, pending.codeChallenge)) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid PKCE code_verifier" });
          return true;
        }

        const tokens = await this.issueTokens(pending.clientId, pending.subject);
        console.log(`[oauth] POST /token grant=authorization_code status=200 client=${pending.clientId}`);
        sendJson(res, 200, tokens);
        return true;
      }

      if (grantType === "refresh_token") {
        const rawRefresh = typeof body.refresh_token === "string" ? body.refresh_token : "";
        const clientId = typeof body.client_id === "string" ? body.client_id : "";
        if (!rawRefresh) {
          sendJson(res, 400, { error: "invalid_grant" });
          return true;
        }
        const state = this.loadOAuthState();
        const refreshHash = sha256Hex(rawRefresh);
        const now = Date.now();
        const idx = state.refreshTokens.findIndex(
          (t) => t.expiresAt > now && safeEqualString(t.hash, refreshHash),
        );
        if (idx === -1) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid or expired refresh token" });
          return true;
        }
        const match = state.refreshTokens[idx];
        if (clientId && match.clientId !== clientId) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "client_id mismatch" });
          return true;
        }
        state.refreshTokens.splice(idx, 1);
        this.saveOAuthState(state);

        const tokens = await this.issueTokens(match.clientId, match.subject);
        sendJson(res, 200, tokens);
        return true;
      }

      sendJson(res, 400, { error: "unsupported_grant_type" });
      return true;
    }

    if (p === "/revoke" && method === "POST") {
      try {
        const body = parseFormOrJson(req.headers["content-type"], await readBody(req));
        const token = typeof body.token === "string" ? body.token : "";
        if (token) {
          const hash = sha256Hex(token);
          const state = this.loadOAuthState();
          state.refreshTokens = state.refreshTokens.filter((t) => !safeEqualString(t.hash, hash));
          this.saveOAuthState(state);
        }
      } catch {
        // RFC 7009: revoke responds 200 even if token is unrecognized
      }
      sendJson(res, 200, {});
      return true;
    }

    return false;
  }
}
