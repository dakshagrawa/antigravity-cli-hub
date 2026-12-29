import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AuthManager } from "../src/auth.js";
import { loadOrInitConfig } from "../src/config.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startAuthServer(cfAccessAud = "test-aud") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-auth-test-"));
  const config = loadOrInitConfig({
    configDir: path.join(tmp, "cfg"),
    stateDir: path.join(tmp, "state"),
  });
  config.cfAccessAud = cfAccessAud;
  config.publicBaseUrl = "https://mcp.example.com";

  const auth = new AuthManager(config, {
    verifyCfAccessJwt: async (jwt) => {
      if (jwt === "valid-cf-jwt") return { email: "owner@example.com" };
      throw new Error("bad jwt");
    },
  });

  const server = http.createServer(async (req, res) => {
    if (await auth.handleHttp(req, res)) return;
    const identity = await auth.authenticateRequest(req);
    if (!identity) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(identity));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  return { baseUrl, auth, config };
}

describe("AuthManager", () => {
  it("serves RFC 9728 and RFC 8414 well-known metadata", async () => {
    const { baseUrl } = await startAuthServer();
    const pr = await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)).json();
    assert.equal(pr.resource, "https://mcp.example.com/mcp");
    const prMcp = await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.equal(prMcp.resource, "https://mcp.example.com/mcp");
    const as = await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json();
    assert.equal(as.issuer, "https://mcp.example.com");
    assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  });

  it("enforces allowedRedirectUris on POST /register", async () => {
    const { baseUrl } = await startAuthServer();

    const ok1 = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Gemini",
        redirect_uris: ["https://vertexaisearch.cloud.google.com/oauth-redirect"],
      }),
    });
    assert.equal(ok1.status, 201);

    const ok2 = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Inspector",
        redirect_uris: ["http://127.0.0.1:6274/oauth/callback"],
      }),
    });
    assert.equal(ok2.status, 201);

    const bad = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Evil",
        redirect_uris: ["https://evil.example/cb"],
      }),
    });
    assert.equal(bad.status, 400);
  });

  it("completes full PKCE S256 flow gated by Cloudflare Access JWT", async () => {
    const { baseUrl, auth } = await startAuthServer("test-aud");
    const reg = (await (
      await fetch(`${baseUrl}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Gemini Web",
          redirect_uris: ["https://vertexaisearch.cloud.google.com/oauth-redirect"],
        }),
      })
    ).json()) as { client_id: string };

    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const authQs = new URLSearchParams({
      client_id: reg.client_id,
      redirect_uri: "https://vertexaisearch.cloud.google.com/oauth-redirect",
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "xyz",
    });

    // Missing CF Access JWT rejected
    const noCf = await fetch(`${baseUrl}/authorize?${authQs}`);
    assert.equal(noCf.status, 401);

    // Valid CF Access JWT returns consent page without form-action (so multi-hop OAuth redirects work in Chromium)
    const consentRes = await fetch(`${baseUrl}/authorize?${authQs}`, {
      headers: { "cf-access-jwt-assertion": "valid-cf-jwt" },
    });
    assert.equal(consentRes.status, 200);
    const csp = consentRes.headers.get("content-security-policy") ?? "";
    assert(csp.includes("frame-ancestors 'none'"), `Missing frame-ancestors in CSP: ${csp}`);
    assert(
      !csp.includes("form-action"),
      `CSP must omit form-action so multi-hop OAuth 302 redirects succeed in Chromium: ${csp}`,
    );
    const html = await consentRes.text();
    const match = html.match(/name="nonce" value="([^"]+)"/);
    assert(match);

    // Approve consent -> 302 with code
    const approveRes = await fetch(`${baseUrl}/authorize`, {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": "valid-cf-jwt",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ nonce: match[1], decision: "allow" }),
      redirect: "manual",
    });
    assert.equal(approveRes.status, 302);
    const location = new URL(approveRes.headers.get("location")!);
    const code = location.searchParams.get("code")!;
    assert.equal(location.searchParams.get("state"), "xyz");

    // Wrong code_verifier fails (single-use code is also consumed)
    const badToken = await fetch(`${baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: reg.client_id,
        redirect_uri: "https://vertexaisearch.cloud.google.com/oauth-redirect",
        code_verifier: "wrong-verifier",
      }),
    });
    assert.equal(badToken.status, 400);

    // Mint fresh code and exchange with valid verifier
    const consentRes2 = await fetch(`${baseUrl}/authorize?${authQs}`, {
      headers: { "cf-access-jwt-assertion": "valid-cf-jwt" },
    });
    const nonce2 = (await consentRes2.text()).match(/name="nonce" value="([^"]+)"/)![1];
    const approveRes2 = await fetch(`${baseUrl}/authorize`, {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": "valid-cf-jwt",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ nonce: nonce2, decision: "allow" }),
      redirect: "manual",
    });
    const code2 = new URL(approveRes2.headers.get("location")!).searchParams.get("code")!;

    const tokRes = await fetch(`${baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code2,
        client_id: reg.client_id,
        redirect_uri: "https://vertexaisearch.cloud.google.com/oauth-redirect",
        code_verifier: verifier,
      }),
    });
    assert.equal(tokRes.status, 200);
    const tokens = (await tokRes.json()) as { access_token: string; refresh_token: string };

    // Access token authenticates protected route
    const meRes = await fetch(`${baseUrl}/protected`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    assert.equal(meRes.status, 200);
    const identity = (await meRes.json()) as { authType: string };
    assert.equal(identity.authType, "oauth");

    // Refresh token rotation
    const refRes = await fetch(`${baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: reg.client_id,
      }),
    });
    assert.equal(refRes.status, 200);
    const refreshed = (await refRes.json()) as { access_token: string; refresh_token: string };
    assert.notEqual(refreshed.refresh_token, tokens.refresh_token);

    // Static Bearer token + revokeAll
    const bearer = auth.createBearerToken("cli-test");
    const bearerOk = await fetch(`${baseUrl}/protected`, {
      headers: { Authorization: `Bearer ${bearer}` },
    });
    assert.equal(bearerOk.status, 200);

    // Ensure revokeAll invalidates bearer immediately (JWT epoch uses seconds so wait not needed for bearer)
    auth.revokeAll();
    const bearerAfter = await fetch(`${baseUrl}/protected`, {
      headers: { Authorization: `Bearer ${bearer}` },
    });
    assert.equal(bearerAfter.status, 401);
  });
});
