import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AgyOrchestrator } from "../src/agy.js";
import { loadOrInitConfig } from "../src/config.js";

const tmpDirs: string[] = [];

function createFakeAgy(dir: string): string {
  const scriptPath = path.join(dir, "fake-agy.mjs");
  const code = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "conversations" && args[1] === "list") {
  console.log("Saved conversations: 1 (total 1.0 MB)");
  console.log("");
  console.log("ID                                    SIZE     MODIFIED          STATUS  TITLE");
  console.log("86c209ec-f4cf-499d-8f80-52f7a0f3b54b  44.6 MB  2026-12-21 00:38  idle    Sample Session");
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
  return scriptPath;
}

function setup(overrides?: { sessionScope?: "allowed_roots" | "bridge_only" | "all"; maxConcurrentAgyJobs?: number; agySandbox?: boolean }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orch-test-"));
  tmpDirs.push(tmp);
  const fakeAgy = createFakeAgy(tmp);
  const config = loadOrInitConfig({
    configDir: path.join(tmp, "cfg"),
    stateDir: path.join(tmp, "state"),
  });
  config.allowedRoots = [tmp];
  config.maxConcurrentAgyJobs = overrides?.maxConcurrentAgyJobs ?? 2;
  config.sessionScope = overrides?.sessionScope ?? "allowed_roots";
  config.agySandbox = overrides?.agySandbox ?? false;
  const orch = new AgyOrchestrator(config, { agyBin: fakeAgy });
  return { tmp, orch, config };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("AgyOrchestrator", () => {
  it("lists saved conversations from tabular output", async () => {
    const { orch } = setup();
    const res = await orch.listSessions(5);
    assert.equal(res.saved.length, 1);
    assert.equal(res.saved[0].id, "86c209ec-f4cf-499d-8f80-52f7a0f3b54b");
    assert.equal(res.saved[0].title, "Sample Session");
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
