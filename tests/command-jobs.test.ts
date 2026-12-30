import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { CommandJobManager } from "../src/command-jobs.js";
import { loadOrInitConfig } from "../src/config.js";

const tmpDirs: string[] = [];

function setup(overrides?: {
  maxConcurrentCommandJobs?: number;
  maxCommandTimeoutSeconds?: number;
  allowUnsandboxedCommands?: boolean;
}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cmdjobs-test-"));
  tmpDirs.push(tmp);
  const config = loadOrInitConfig({
    configDir: path.join(tmp, "cfg"),
    stateDir: path.join(tmp, "state"),
  });
  config.allowedRoots = [tmp];
  config.maxConcurrentCommandJobs = overrides?.maxConcurrentCommandJobs ?? 2;
  config.maxCommandTimeoutSeconds = overrides?.maxCommandTimeoutSeconds ?? 60;
  config.allowUnsandboxedCommands = overrides?.allowUnsandboxedCommands ?? true;
  return { tmp, config, mgr: new CommandJobManager(config) };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CommandJobManager", () => {
  it("starts a background job, polls until completion, and truncates stdout tail", async () => {
    const { tmp, mgr } = setup();
    const job = await mgr.startJob({
      command: process.execPath,
      args: ["-e", "console.log('HEAD-' + 'x'.repeat(2000) + '-TAIL')"],
      cwd: tmp,
      waitSeconds: 0,
      maxBytes: 1024,
      forceAllowlist: true,
    });
    assert("jobId" in job);
    assert.equal(job.sandboxMode, "allowlist");

    let current = mgr.getJob(job.jobId);
    const deadline = Date.now() + 5000;
    while (current && current.status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      current = mgr.getJob(job.jobId);
    }

    assert(current);
    assert.equal(current.status, "completed");
    assert.equal(current.exitCode, 0);
    assert.equal(current.stdoutTruncated, true);
    assert.equal(current.stdout.includes("HEAD-"), false);
    assert.equal(current.stdout.includes("-TAIL"), true);
  });

  it("enforces concurrency cap and supports clean cancellation", async () => {
    const { tmp, mgr } = setup({ maxConcurrentCommandJobs: 1 });
    const j1 = await mgr.startJob({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 10000)"],
      cwd: tmp,
      waitSeconds: 0,
      forceAllowlist: true,
    });
    assert("jobId" in j1 && j1.status === "running");

    const j2 = await mgr.startJob({
      command: "echo",
      args: ["blocked"],
      cwd: tmp,
      waitSeconds: 0,
      forceAllowlist: true,
    });
    assert.equal(j2.status, "busy");
    if (j2.status === "busy") {
      assert.deepEqual(j2.activeJobIds, [j1.jobId]);
    }

    const cancelled = await mgr.cancelJob(j1.jobId);
    assert.equal(cancelled, true);
    assert.equal(mgr.getJob(j1.jobId)?.status, "cancelled");
  });

  it("enforces timeout on long-running jobs", async () => {
    const { tmp, mgr } = setup();
    const job = await mgr.startJob({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 10000)"],
      cwd: tmp,
      timeoutMs: 200,
      waitSeconds: 5,
      forceAllowlist: true,
    });
    assert("jobId" in job);
    assert.equal(job.status, "timed_out");
    assert.match(job.error ?? "", /exceeded timeout/);
  });
});
