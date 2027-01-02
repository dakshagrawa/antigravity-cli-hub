import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { AgyOrchestrator } from "../src/agy.js";
import { loadOrInitConfig } from "../src/config.js";

const tmpDirs: string[] = [];

function createFakeAgy(dir: string, extraRows = 0): { scriptPath: string; argsLogPath: string } {
  const scriptPath = path.join(dir, "fake-agy.mjs");
  const argsLogPath = path.join(dir, "agy-args.log");
  const code = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(args) + "\\n");
if (args[0] === "conversations" && args[1] === "list") {
  console.log("Saved conversations: " + (1 + ${extraRows}) + " (total 1.0 MB)");
  console.log("");
  console.log("ID                                    SIZE     MODIFIED          STATUS  TITLE");
  // Emit oldest first to simulate agy's default ordering.
  for (let i = 0; i < ${extraRows}; i++) {
    const id = String(i).padStart(8, "0") + "-0000-0000-0000-000000000000";
    console.log(id + "  1.0 MB   2026-01-01 00:00  idle    Old Session " + i);
  }
  console.log("86c209ec-f4cf-499d-8f80-52f7a0f3b54b  44.6 MB  2026-12-21 00:38  idle    Sample Recent Session");
  process.exit(0);
}
const promptIdx = args.indexOf("-p");
const prompt = promptIdx >= 0 ? args[promptIdx + 1] : "";
if (prompt === "SLOW") {
  console.log(JSON.stringify({ conversation_id: "11111111-1111-1111-1111-111111111111", text: "working..." }));
  setTimeout(() => {
    console.log(JSON.stringify({ result: "slow-done" }));
    process.exit(0);
  }, 1500);
} else if (prompt === "ARGS") {
  console.log(JSON.stringify({ conversation_id: "22222222-2222-2222-2222-222222222222", result: JSON.stringify(args) }));
} else {
  console.log(JSON.stringify({ conversation_id: "33333333-3333-3333-3333-333333333333", result: "echo:" + prompt }));
}
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  return { scriptPath, argsLogPath };
}

function createDesktopDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        nesting_depth integer NOT NULL DEFAULT 0,
        battle_id text NOT NULL DEFAULT "",
        winning_conversation_id text NOT NULL DEFAULT "",
        not_fully_idle numeric NOT NULL DEFAULT false,
        killed numeric NOT NULL DEFAULT false,
        last_user_input_time datetime NOT NULL DEFAULT "",
        last_user_input_step_index integer NOT NULL DEFAULT -1,
        app_data_dir text NOT NULL DEFAULT "",
        raw_summary blob,
        group_id text NOT NULL DEFAULT ""
      );
    `);
    const ins = db.prepare(`
      INSERT INTO conversation_summaries
        (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, parent_conversation_id, app_data_dir)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // Top-level Desktop session (newest)
    ins.run(
      "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      "Desktop Feature Plan",
      "Planning desktop architecture",
      42,
      "2026-12-30 06:10:00.123456789+00:00",
      '["file:///workspace/demo"]',
      "CASCADE_RUN_STATUS_RUNNING",
      "",
      "",
      "antigravity",
    );
    // Child subagent row (should be excluded)
    ins.run(
      "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      "Child Subagent",
      "Hidden child",
      5,
      "2026-12-30 06:12:00.000000000+00:00",
      "",
      "CASCADE_RUN_STATUS_IDLE",
      "",
      "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      "antigravity",
    );
    // Duplicate ID matching CLI row (CLI should win)
    ins.run(
      "86c209ec-f4cf-499d-8f80-52f7a0f3b54b",
      "Duplicate From DB",
      "Should yield to CLI",
      10,
      "2026-12-21 00:38:00.000000000+00:00",
      "",
      "CASCADE_RUN_STATUS_IDLE",
      "CORTEX_TRAJECTORY_SOURCE_CLI",
      "",
      "antigravity-cli",
    );
  } finally {
    db.close();
  }
}

function setup(overrides?: {
  sessionScope?: "allowed_roots" | "bridge_only" | "all";
  maxConcurrentAgyJobs?: number;
  agySandbox?: boolean;
  extraCliRows?: number;
  withDesktopDb?: boolean;
  desktopApi?: { address: string; csrfToken: string } | null;
}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orch-test-"));
  tmpDirs.push(tmp);
  const { scriptPath, argsLogPath } = createFakeAgy(tmp, overrides?.extraCliRows ?? 0);
  const desktopDbPath = path.join(tmp, "conversation_summaries.db");
  const brainDir = path.join(tmp, "brain");
  if (overrides?.withDesktopDb) {
    createDesktopDb(desktopDbPath);
    const txDir = path.join(
      brainDir,
      "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      ".system_generated",
      "logs",
    );
    fs.mkdirSync(txDir, { recursive: true });
    fs.writeFileSync(path.join(txDir, "transcript.jsonl"), '{"role":"user","text":"Build feature X"}\n');
  }
  const config = loadOrInitConfig({
    configDir: path.join(tmp, "cfg"),
    stateDir: path.join(tmp, "state"),
  });
  config.allowedRoots = [tmp];
  config.maxConcurrentAgyJobs = overrides?.maxConcurrentAgyJobs ?? 2;
  config.sessionScope = overrides?.sessionScope ?? "allowed_roots";
  config.agySandbox = overrides?.agySandbox ?? false;
  const orch = new AgyOrchestrator(config, {
    agyBin: scriptPath,
    desktopDbPath,
    brainDir,
    desktopApi: overrides?.desktopApi ?? null,
    openDesktop: () => false,
  });
  return { tmp, orch, config, argsLogPath };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("AgyOrchestrator", () => {
  it("invokes --limit 0, sorts >100 CLI rows newest-first, filters by query, and paginates", async () => {
    const { orch, argsLogPath } = setup({ extraCliRows: 120 });
    const res = await orch.listSessions({ limit: 5, offset: 0 });
    assert.equal(res.totalCount, 121);
    assert.equal(res.hasMore, true);
    assert.equal(res.saved.length, 5);
    assert.equal(res.saved[0].id, "86c209ec-f4cf-499d-8f80-52f7a0f3b54b");
    assert.equal(res.saved[0].source, "cli");
    assert.equal(res.saved[0].title, "Sample Recent Session");

    const passedArgs = JSON.parse(fs.readFileSync(argsLogPath, "utf8").trim()) as string[];
    assert.deepEqual(passedArgs, ["conversations", "list", "--limit", "0"]);

    const filtered = await orch.listSessions({ query: "old session 99", limit: 10 });
    assert.equal(filtered.totalCount, 1);
    assert.equal(filtered.saved[0].title, "Old Session 99");
  });

  it("merges and deduplicates CLI and Desktop sessions, excludes subagents, and filters by source", async () => {
    const { orch } = setup({ withDesktopDb: true });
    const all = await orch.listSessions({ limit: 10 });
    assert.equal(all.totalCount, 2);
    assert.equal(all.saved[0].id, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    assert.equal(all.saved[0].source, "desktop");
    assert.equal(all.saved[0].status, "running");
    assert.equal(all.saved[0].title, "Desktop Feature Plan");
    assert.deepEqual(all.saved[0].workspaces, ["file:///workspace/demo"]);
    assert.equal(all.saved[1].id, "86c209ec-f4cf-499d-8f80-52f7a0f3b54b");
    assert.equal(all.saved[1].source, "cli");

    const desktopOnly = await orch.listSessions({ source: "desktop" });
    assert.equal(desktopOnly.totalCount, 1);
    assert.equal(desktopOnly.saved[0].source, "desktop");

    const cliOnly = await orch.listSessions({ source: "cli" });
    assert.equal(cliOnly.totalCount, 1);
    assert.equal(cliOnly.saved[0].source, "cli");
  });

  it("reads Desktop metadata/transcript, rejects sendMessage on Desktop-only IDs, and seeds CLI sessions", async () => {
    const { orch, tmp, argsLogPath } = setup({ withDesktopDb: true });
    const read = await orch.readSession("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    assert.equal(read.source, "desktop");
    assert.equal(read.readBackend, "desktop");
    assert.match(read.text, /Desktop Feature Plan/);
    assert.match(read.text, /Build feature X/);

    const cliRead = await orch.readSession("86c209ec-f4cf-499d-8f80-52f7a0f3b54b");
    assert.equal(cliRead.source, "cli");
    assert.equal(cliRead.readBackend, "cli");

    await assert.rejects(
      orch.sendMessage({
        conversationId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        prompt: "follow up",
      }),
      /Antigravity Desktop session/,
    );
    assert.equal(fs.existsSync(argsLogPath), false);

    const seeded = await orch.startSession({
      prompt: "Execute phase 1",
      cwd: tmp,
      target: "cli",
      seedFromConversationId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      waitSeconds: 5,
    });
    assert(seeded.status === "completed");
    assert.match(seeded.finalText ?? "", /Build feature X/);
    assert.match(seeded.finalText ?? "", /Execute phase 1/);

    // Even when a Desktop session ID also appears in bridge jobs.json, source must match listSessions().
    const stateDir = path.join(tmp, "state");
    fs.writeFileSync(
      path.join(stateDir, "jobs.json"),
      JSON.stringify([
        {
          jobId: "job_desktop_ref",
          conversationId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
          status: "completed",
          cwd: tmp,
          prompt: "bridge follow-up",
          mode: "plan",
          startedAt: new Date().toISOString(),
          outputTail: ["done"],
        },
      ]),
    );
    const reloadedCfg = loadOrInitConfig({
      configDir: path.join(tmp, "cfg"),
      stateDir,
    });
    reloadedCfg.allowedRoots = [tmp];
    const reloaded = new AgyOrchestrator(reloadedCfg, {
      agyBin: path.join(tmp, "fake-agy.mjs"),
      desktopDbPath: path.join(tmp, "conversation_summaries.db"),
      brainDir: path.join(tmp, "brain"),
      desktopApi: null,
      openDesktop: () => false,
    });
    const relisted = await reloaded.listSessions({ limit: 10 });
    const relistedDesktop = relisted.saved.find(
      (s) => s.id === "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    );
    const reread = await reloaded.readSession("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    assert.equal(relistedDesktop?.source, "desktop");
    assert.equal(reread.source, "desktop");
    assert.equal(reread.readBackend, "desktop");
  });

  it("matches listSessions CLI precedence when an ID appears in both Desktop DB and CLI list", async () => {
    const { orch, tmp } = setup({ withDesktopDb: true });
    const db = new DatabaseSync(path.join(tmp, "conversation_summaries.db"));
    try {
      db.prepare(
        `UPDATE conversation_summaries SET app_data_dir = 'antigravity', source = '' WHERE conversation_id = ?`,
      ).run("86c209ec-f4cf-499d-8f80-52f7a0f3b54b");
    } finally {
      db.close();
    }
    const stateDir = path.join(tmp, "state");
    fs.writeFileSync(
      path.join(stateDir, "jobs.json"),
      JSON.stringify([
        {
          jobId: "job_cli_dual",
          conversationId: "86c209ec-f4cf-499d-8f80-52f7a0f3b54b",
          status: "completed",
          cwd: tmp,
          prompt: "dual check",
          mode: "plan",
          startedAt: new Date().toISOString(),
          outputTail: ["ok"],
        },
      ]),
    );
    const cfg = loadOrInitConfig({ configDir: path.join(tmp, "cfg"), stateDir });
    cfg.allowedRoots = [tmp];
    const reloaded = new AgyOrchestrator(cfg, {
      agyBin: path.join(tmp, "fake-agy.mjs"),
      desktopDbPath: path.join(tmp, "conversation_summaries.db"),
      brainDir: path.join(tmp, "brain"),
      desktopApi: null,
      openDesktop: () => false,
    });
    const listed = await reloaded.listSessions({ limit: 10 });
    const entry = listed.saved.find((s) => s.id === "86c209ec-f4cf-499d-8f80-52f7a0f3b54b");
    const read = await reloaded.readSession("86c209ec-f4cf-499d-8f80-52f7a0f3b54b");
    assert.equal(entry?.source, "cli");
    assert.equal(read.source, "cli");
    void orch;
  });

  it("creates Desktop handoff packets without LS API and calls CreateConversation when LS API is set", async () => {
    const { orch, tmp } = setup({ withDesktopDb: true });
    const handoff = await orch.startSession({
      prompt: "Major refactor",
      cwd: tmp,
      target: "desktop",
      title: "Refactor Task",
      openDesktop: false,
    });
    assert.equal(handoff.status, "desktop_handoff");
    if (handoff.status === "desktop_handoff") {
      assert(handoff.handoffFile && fs.existsSync(handoff.handoffFile));
      const content = fs.readFileSync(handoff.handoffFile, "utf8");
      assert.match(content, /Refactor Task/);
      assert.match(content, /Major refactor/);
    }

    let seenCsrf = "";
    let seenBody = "";
    const mockLs = http.createServer(async (req, res) => {
      if (req.url === "/product.v1.ConversationService/CreateConversation" && req.method === "POST") {
        seenCsrf = String(req.headers["x-antigravity-csrf-token"] ?? "");
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        seenBody = Buffer.concat(chunks).toString("utf8");
        const payload = JSON.stringify({
          conversation: {
            id: "cccccccc-cccc-cccc-cccc-cccccccccccc",
            annotations: { title: "LS Created" },
            state: { runState: "RUN_STATE_RUNNING" },
          },
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(payload);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => mockLs.listen(0, "127.0.0.1", resolve));
    const addr = mockLs.address();
    assert(addr && typeof addr === "object");

    try {
      const lsSetup = setup({
        desktopApi: { address: `127.0.0.1:${addr.port}`, csrfToken: "test-csrf" },
      });
      const started = await lsSetup.orch.startSession({
        prompt: "Review architecture",
        cwd: lsSetup.tmp,
        target: "desktop",
        title: "LS Created",
      });
      assert.equal(started.status, "desktop_started");
      if (started.status === "desktop_started") {
        assert.equal(started.conversationId, "cccccccc-cccc-cccc-cccc-cccccccccccc");
        assert.equal(started.title, "LS Created");
      }
      assert.equal(seenCsrf, "test-csrf");
      assert.match(seenBody, /Review architecture/);
    } finally {
      await new Promise<void>((resolve) => mockLs.close(() => resolve()));
    }
  });

  it("clamps mode ceiling, never skips permissions, and respects agySandbox config", async () => {
    const { tmp, orch } = setup({ agySandbox: false });
    const job = await orch.startSession({
      prompt: "ARGS",
      cwd: tmp,
      mode: "auto",
      waitSeconds: 5,
    });
    assert(job.status === "completed");
    const passedArgs = JSON.parse(job.finalText!) as string[];
    assert(!passedArgs.includes("--sandbox"));
    assert(!passedArgs.includes("--dangerously-skip-permissions"));
    const modeIdx = passedArgs.indexOf("--mode");
    assert.equal(passedArgs[modeIdx + 1], "accept-edits");

    const sandboxed = setup({ agySandbox: true });
    const job2 = await sandboxed.orch.startSession({
      prompt: "ARGS",
      cwd: sandboxed.tmp,
      mode: "auto",
      waitSeconds: 5,
    });
    assert(job2.status === "completed");
    const passedArgs2 = JSON.parse(job2.finalText!) as string[];
    assert(passedArgs2.includes("--sandbox"));
    assert(!passedArgs2.includes("--dangerously-skip-permissions"));
  });

  it("supports async polling, concurrency cap, and cancellation", async () => {
    const { tmp, orch } = setup({ maxConcurrentAgyJobs: 2 });
    const j1 = await orch.startSession({ prompt: "SLOW", cwd: tmp, waitSeconds: 0 });
    const j2 = await orch.startSession({ prompt: "SLOW", cwd: tmp, waitSeconds: 0 });
    assert.equal(j1.status, "running");
    assert.equal(j2.status, "running");

    const j3 = await orch.startSession({ prompt: "hi", cwd: tmp, waitSeconds: 0 });
    assert.equal(j3.status, "busy");
    if (j3.status === "busy") {
      assert.equal(j3.activeJobIds.length, 2);
    }

    assert("jobId" in j1 && "jobId" in j2);
    const cancelled = await orch.cancelJob(j1.jobId);
    assert.equal(cancelled, true);
    assert.equal(orch.getJob(j1.jobId)?.status, "cancelled");

    await orch.cancelJob(j2.jobId);
  });

  it("enforces sessionScope bridge_only on sendMessage", async () => {
    const { orch } = setup({ sessionScope: "bridge_only" });
    await assert.rejects(
      orch.sendMessage({ conversationId: "86c209ec-f4cf-499d-8f80-52f7a0f3b54b", prompt: "hi" }),
      /bridge_only/,
    );
  });
});
