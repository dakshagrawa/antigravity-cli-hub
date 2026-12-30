import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AgyOrchestrator } from "../src/agy.js";
import { AuthManager } from "../src/auth.js";
import { loadOrInitConfig } from "../src/config.js";
import { createBridgeHttpServer } from "../src/server.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function mcpPost(baseUrl: string, token: string, payload: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let parsed: Record<string, unknown>;
  if (text.trim().startsWith("{")) {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } else {
    const dataLine = text.split(/\r?\n/).find((l) => l.startsWith("data:"));
    assert(dataLine, `Unexpected MCP response: ${text}`);
    parsed = JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
  }
  return { status: res.status, body: parsed };
}

describe("MCP Streamable HTTP server", () => {
  it("serves healthz, enforces auth, lists 14 tools, enforces path jail, and audits without token leak", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-srv-test-"));
    const config = loadOrInitConfig({
      configDir: path.join(tmp, "cfg"),
      stateDir: path.join(tmp, "state"),
    });
    config.allowedRoots = [tmp];
    const auth = new AuthManager(config);
    const agy = new AgyOrchestrator(config);
    const server = createBridgeHttpServer({ config, auth, agy });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    // Healthz
    const hz = await fetch(`${baseUrl}/healthz`);
    assert.equal(hz.status, 200);
    assert.deepEqual(await hz.json(), { ok: true, service: "agy-mcp-bridge" });

    // Unauthenticated /mcp -> 401 with WWW-Authenticate
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(unauth.status, 401);
    assert(unauth.headers.get("www-authenticate")?.includes("oauth-protected-resource"));

    const token = auth.createBearerToken("test-cli");

    // Initialize + tools/list
    const initRes = await mcpPost(baseUrl, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    assert.equal(initRes.status, 200);
    assert.equal(
      (initRes.body.result as { serverInfo?: { name?: string } }).serverInfo?.name,
      "Antigravity-CLI Bridge",
    );

    const listRes = await mcpPost(baseUrl, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    assert.equal(listRes.status, 200);
    const tools = ((listRes.body.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    assert.equal(tools.length, 14);
    for (const expected of [
      "agy_list_sessions",
      "agy_start_session",
      "agy_send_message",
      "agy_get_job",
      "agy_cancel_job",
      "agy_read_session",
      "desktop_system_status",
      "desktop_files_list",
      "desktop_file_read",
      "desktop_file_write",
      "desktop_run_command",
      "desktop_get_command_job",
      "desktop_cancel_command_job",
      "desktop_open",
    ]) {
      assert(tools.includes(expected), `Missing tool: ${expected}`);
    }

    // Write + read inside allowedRoot
    const testFile = path.join(tmp, "note.txt");
    const wr = await mcpPost(baseUrl, token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "desktop_file_write", arguments: { path: testFile, content: "hello bridge" } },
    });
    assert.equal(wr.status, 200);
    const rd = await mcpPost(baseUrl, token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "desktop_file_read", arguments: { path: testFile } },
    });
    assert.equal(rd.status, 200);
    assert(JSON.stringify(rd.body).includes("hello bridge"));

    // Blocked .env read returns isError
    const envPath = path.join(tmp, ".env");
    fs.writeFileSync(envPath, "SECRET=123");
    const badRd = await mcpPost(baseUrl, token, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "desktop_file_read", arguments: { path: envPath } },
    });
    assert.equal((badRd.body.result as { isError?: boolean }).isError, true);

    // desktop_files_list hides dotfiles by default and supports pagination
    fs.writeFileSync(path.join(tmp, ".dotfile"), "hidden");
    const listFiles = await mcpPost(baseUrl, token, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "desktop_files_list", arguments: { path: tmp, type: "file" } },
    });
    assert.equal(listFiles.status, 200);
    const listPayload = JSON.parse(
      ((listFiles.body.result as { content: Array<{ text: string }> }).content[0]).text,
    ) as { totalCount: number; hasMore: boolean; items: Array<{ name: string }> };
    assert.equal(listPayload.totalCount, 1);
    assert.equal(listPayload.hasMore, false);
    assert.equal(listPayload.items[0].name, "note.txt");

    // desktop_run_command background + desktop_get_command_job
    const bgRun = await mcpPost(baseUrl, token, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "desktop_run_command",
        arguments: { command: "echo", args: ["async-ok"], cwd: tmp, background: true, waitSeconds: 5 },
      },
    });
    assert.equal(bgRun.status, 200);
    const bgJob = JSON.parse(
      ((bgRun.body.result as { content: Array<{ text: string }> }).content[0]).text,
    ) as { jobId: string; status: string; stdout: string };
    assert.equal(bgJob.status, "completed");
    assert.equal(bgJob.stdout.trim(), "async-ok");

    const pollJob = await mcpPost(baseUrl, token, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "desktop_get_command_job", arguments: { jobId: bgJob.jobId } },
    });
    assert.equal(pollJob.status, 200);
    assert(JSON.stringify(pollJob.body).includes(bgJob.jobId));

    // Audit log recorded calls without leaking the bearer token
    const audit = fs.readFileSync(path.join(config.stateDir, "audit.jsonl"), "utf8");
    assert(audit.includes("desktop_file_write"));
    assert(audit.includes("desktop_file_read"));
    assert(audit.includes("desktop_get_command_job"));
    assert(!audit.includes(token));
  });

  it("prints status and usage instead of starting when run with no arguments", () => {
    const cliPath = path.resolve(process.cwd(), "dist", "cli.js");
    const res = spawnSync(process.execPath, [cliPath], { encoding: "utf8" });
    assert.equal(res.status, 0);
    assert(res.stdout.includes("Usage:"));
    assert(res.stdout.includes("agyhub"));
  });

  it("supports version, -v, --version, config, and token list commands", () => {
    const cliPath = path.resolve(process.cwd(), "dist", "cli.js");
    for (const flag of ["version", "-v", "--version"]) {
      const res = spawnSync(process.execPath, [cliPath, flag], { encoding: "utf8" });
      assert.equal(res.status, 0);
      assert(res.stdout.startsWith("agyhub v0.2.0"), `Unexpected output for ${flag}: ${res.stdout}`);
    }

    const cfgRes = spawnSync(process.execPath, [cliPath, "config"], { encoding: "utf8" });
    assert.equal(cfgRes.status, 0);
    const parsedCfg = JSON.parse(cfgRes.stdout) as { port?: number; host?: string };
    assert.equal(parsedCfg.host, "127.0.0.1");

    const tokRes = spawnSync(process.execPath, [cliPath, "token", "list"], { encoding: "utf8" });
    assert.equal(tokRes.status, 0);
  });
});
