import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AuthManager } from "../src/auth.js";
import { loadOrInitConfig } from "../src/config.js";
import { canOpenBrowser, startWebUiServer } from "../src/webui.js";

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agyhub-webui-test-"));
  const configDir = path.join(dir, "config");
  const stateDir = path.join(dir, "state");
  const config = loadOrInitConfig({ configDir, stateDir });
  const auth = new AuthManager(config);
  return { dir, config, auth };
}

describe("canOpenBrowser", () => {
  it("returns false on headless Linux without DISPLAY or WAYLAND_DISPLAY", () => {
    assert.equal(canOpenBrowser({}, "linux", () => true), false);
  });

  it("returns true on Linux when DISPLAY and xdg-open are present", () => {
    assert.equal(
      canOpenBrowser({ DISPLAY: ":0" }, "linux", (b) => b === "xdg-open"),
      true,
    );
  });

  it("returns false on Linux when DISPLAY is set but no browser opener exists", () => {
    assert.equal(canOpenBrowser({ DISPLAY: ":0" }, "linux", () => false), false);
  });

  it("returns false over SSH on macOS", () => {
    assert.equal(canOpenBrowser({ SSH_CONNECTION: "1 2 3 4" }, "darwin", () => true), false);
  });
});

describe("Local Web UI server", () => {
  it("serves HTML at /, enforces ephemeral session token and origin checks, and returns state", async () => {
    const { dir, config, auth } = makeTempEnv();
    const ui = await startWebUiServer({
      config,
      auth,
      versionInfo: { version: "0.2.0", sha: "testsha" },
      initialTab: "setup",
      hasBinary: (b) => b === "agy" || b === "cloudflared",
      probeBwrap: () => true,
      detectCloudflaredEnvironment: () => ({
        mode: "local",
        configPath: "/home/test/.cloudflared/config.yml",
        existingTunnels: ["my-tunnel"],
      }),
      isSystemdUserActive: () => true,
      isServiceActive: () => true,
      checkHealthz: async () => true,
    });

    try {
      const base = `http://127.0.0.1:${ui.port}`;

      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /agyhub/);
      assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");

      // Missing token -> 401
      const unauth = await fetch(`${base}/api/state`);
      assert.equal(unauth.status, 401);

      // Foreign origin -> 403
      const badOrigin = await fetch(`${base}/api/state`, {
        headers: {
          "X-Agyhub-Token": ui.token,
          Origin: "https://evil.example.com",
        },
      });
      assert.equal(badOrigin.status, 403);

      // Valid token -> 200 with diagnostics
      const okRes = await fetch(`${base}/api/state`, {
        headers: { "X-Agyhub-Token": ui.token },
      });
      assert.equal(okRes.status, 200);
      const data = (await okRes.json()) as {
        version: string;
        env: { localHealthy: boolean; agyInstalled: boolean; bwrapActive: boolean };
        doctor: Array<{ status: string; label: string }>;
      };
      assert.equal(data.version, "0.2.0");
      assert.equal(data.env.localHealthy, true);
      assert.equal(data.env.agyInstalled, true);
      assert.equal(data.env.bwrapActive, true);
      assert.ok(data.doctor.some((d) => d.label === "Local /healthz" && d.status === "ok"));
    } finally {
      await ui.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles Cloudflare setup, local Bearer setup, settings updates, service control, and token lifecycle", async () => {
    const { dir, config, auth } = makeTempEnv();
    let installed = false;
    let enabled = false;
    const serviceActions: string[] = [];

    const ui = await startWebUiServer({
      config,
      auth,
      versionInfo: { version: "0.2.0" },
      hasBinary: () => true,
      probeBwrap: () => true,
      detectCloudflaredEnvironment: () => ({
        mode: "local",
        configPath: "/tmp/cf.yml",
        existingTunnels: ["demo-tunnel"],
      }),
      isSystemdUserActive: () => true,
      isServiceActive: () => true,
      installService: () => {
        installed = true;
        return { unitPath: "/tmp/unit", ctlPath: "/tmp/ctl" };
      },
      enableService: () => {
        enabled = true;
        return true;
      },
      controlService: (action) => {
        serviceActions.push(action);
        return { ok: true };
      },
      readLogs: () => ({ ok: true, lines: ["line 1", "line 2"] }),
      checkHealthz: async () => true,
    });

    try {
      const base = `http://127.0.0.1:${ui.port}`;
      const headers = {
        "X-Agyhub-Token": ui.token,
        "Content-Type": "application/json",
      };

      // 1. Cloudflare setup normalizes team, warns on dashed UUID AUD, installs/enables service
      const cfRes = await fetch(`${base}/api/setup`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "cloudflare",
          publicBaseUrl: "https://agy.example.com/",
          cfAccessTeam: "https://myteam.cloudflareaccess.com/",
          cfAccessAud: "12345678-1234-1234-1234-1234567890ab",
          port: 9125,
          installAndStartService: true,
        }),
      });
      assert.equal(cfRes.status, 200);
      const cfBody = (await cfRes.json()) as {
        ok: boolean;
        warnings: string[];
        serviceInstalled: boolean;
        serviceStarted: boolean;
        nextSteps: { mcpUrl: string; dnsCommand: string; ingressYaml: string };
      };
      assert.equal(cfBody.ok, true);
      assert.equal(cfBody.serviceInstalled, true);
      assert.equal(cfBody.serviceStarted, true);
      assert.equal(installed, true);
      assert.equal(enabled, true);
      assert.equal(config.publicBaseUrl, "https://agy.example.com");
      assert.equal(config.cfAccessTeam, "myteam");
      assert.equal(config.port, 9125);
      assert.ok(cfBody.warnings.length >= 2);
      assert.equal(cfBody.nextSteps.mcpUrl, "https://agy.example.com/mcp");
      assert.match(cfBody.nextSteps.dnsCommand, /demo-tunnel agy\.example\.com/);
      assert.match(cfBody.nextSteps.ingressYaml, /http:\/\/127\.0\.0\.1:9125/);

      // 2. Local Bearer setup mints one-time token
      const localRes = await fetch(`${base}/api/setup`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "local", port: 9122 }),
      });
      assert.equal(localRes.status, 200);
      const localBody = (await localRes.json()) as { bearerToken?: string; nextSteps: { mcpUrl: string } };
      assert.ok(localBody.bearerToken && localBody.bearerToken.length > 10);
      assert.equal(localBody.nextSteps.mcpUrl, "http://127.0.0.1:9122/mcp");

      // 3. Settings update validates atomically and restarts service
      const badSettings = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers,
        body: JSON.stringify({ updates: { maxConcurrentAgyJobs: "99" } }),
      });
      assert.equal(badSettings.status, 400);

      const goodSettings = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          updates: { maxConcurrentAgyJobs: "3", agySandbox: "true" },
          restart: true,
        }),
      });
      assert.equal(goodSettings.status, 200);
      assert.equal(config.maxConcurrentAgyJobs, 3);
      assert.equal(config.agySandbox, true);
      assert.deepEqual(serviceActions, ["restart"]);

      // 4. Logs endpoint
      const logsRes = await fetch(`${base}/api/logs`, {
        headers: { "X-Agyhub-Token": ui.token },
      });
      assert.equal(logsRes.status, 200);
      const logsBody = (await logsRes.json()) as { ok: boolean; lines: string[] };
      assert.deepEqual(logsBody.lines, ["line 1", "line 2"]);

      // 5. Token create, revoke single, revoke all
      const createTok = await fetch(`${base}/api/tokens`, {
        method: "POST",
        headers,
        body: JSON.stringify({ label: "ci-runner" }),
      });
      assert.equal(createTok.status, 200);
      const created = (await createTok.json()) as {
        token: string;
        tokens: Array<{ id: string; label: string }>;
      };
      const ciTok = created.tokens.find((t) => t.label === "ci-runner");
      assert.ok(ciTok);

      const delTok = await fetch(`${base}/api/tokens/${encodeURIComponent(ciTok.id)}`, {
        method: "DELETE",
        headers: { "X-Agyhub-Token": ui.token },
      });
      assert.equal(delTok.status, 200);

      const revokeAll = await fetch(`${base}/api/tokens/revoke-all`, {
        method: "POST",
        headers: { "X-Agyhub-Token": ui.token },
      });
      assert.equal(revokeAll.status, 200);
      assert.equal(auth.listTokens().length, 0);
    } finally {
      await ui.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
