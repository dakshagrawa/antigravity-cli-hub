import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { assertAllowedPath, buildBwrapArgs, runSandboxedCommand } from "../src/guard.js";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-guard-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("assertAllowedPath", () => {
  it("allows regular files inside allowedRoots", () => {
    const root = makeTempDir();
    const f = path.join(root, "hello.txt");
    fs.writeFileSync(f, "hi");
    assert.equal(assertAllowedPath(f, [root]), fs.realpathSync(f));
  });

  it("rejects paths outside allowedRoots", () => {
    const root = makeTempDir();
    const other = makeTempDir();
    const f = path.join(other, "secret.txt");
    fs.writeFileSync(f, "nope");
    assert.throws(() => assertAllowedPath(f, [root]), /outside allowedRoots/);
  });

  it("rejects blocked credential files and dirs inside allowedRoots", () => {
    const root = makeTempDir();
    const blocked = [
      ".env",
      ".env.local",
      path.join(".ssh", "id_rsa"),
      path.join(".cloudflared", "cert.pem"),
      path.join(".config", "sops", "age", "keys.txt"),
      path.join(".config", "agy-mcp-bridge", "oauth-secret.key"),
      "private.key",
      "cert.pem",
    ];
    for (const rel of blocked) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, "secret");
      assert.throws(() => assertAllowedPath(full, [root]), /blocked sensitive path/);
    }
  });

  it("rejects symlinks inside allowedRoots pointing to blocked or outside files", () => {
    const root = makeTempDir();
    const outside = makeTempDir();
    const targetOutside = path.join(outside, "data.txt");
    fs.writeFileSync(targetOutside, "secret");
    const linkOutside = path.join(root, "link-outside");
    fs.symlinkSync(targetOutside, linkOutside);
    assert.throws(() => assertAllowedPath(linkOutside, [root]), /outside allowedRoots/);

    const envFile = path.join(root, ".env");
    fs.writeFileSync(envFile, "TOKEN=1");
    const linkEnv = path.join(root, "innocent.txt");
    fs.symlinkSync(envFile, linkEnv);
    assert.throws(() => assertAllowedPath(linkEnv, [root]), /blocked sensitive path/);
  });

  it("supports allowNonExistent while still blocking sensitive names", () => {
    const root = makeTempDir();
    const ok = path.join(root, "newdir", "file.txt");
    assert.equal(
      assertAllowedPath(ok, [root], { allowNonExistent: true }),
      path.join(fs.realpathSync(root), "newdir", "file.txt"),
    );
    assert.throws(
      () => assertAllowedPath(path.join(root, ".env.prod"), [root], { allowNonExistent: true }),
      /blocked sensitive path/,
    );
  });
});

describe("runSandboxedCommand", () => {
  it("runs safe commands and strips secret env vars", async () => {
    const root = makeTempDir();
    process.env.ANTIGRAVITY_CSRF_TOKEN = "super-secret-token";
    try {
      const res = await runSandboxedCommand({
        command: "node",
        args: ["-e", "console.log(process.env.ANTIGRAVITY_CSRF_TOKEN ?? 'STRIPPED')"],
        cwd: root,
        allowedRoots: [root],
        forceAllowlist: true,
      });
      assert.equal(res.exitCode, 0);
      assert.equal(res.sandboxMode, "allowlist");
      assert.equal(res.stdout.trim(), "STRIPPED");
    } finally {
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    }
  });

  it("rejects shells, sudo, and blocked credential arguments", async () => {
    const root = makeTempDir();
    await assert.rejects(
      runSandboxedCommand({ command: "sh", args: ["-c", "echo hi"], cwd: root, allowedRoots: [root], forceAllowlist: true }),
      /denied/,
    );
    await assert.rejects(
      runSandboxedCommand({ command: "sudo", args: ["ls"], cwd: root, allowedRoots: [root], forceAllowlist: true }),
      /denied/,
    );
    const envPath = path.join(root, ".env");
    fs.writeFileSync(envPath, "SECRET=1");
    await assert.rejects(
      runSandboxedCommand({ command: "cat", args: [envPath], cwd: root, allowedRoots: [root], forceAllowlist: true }),
      /blocked path/,
    );
  });

  it("enforces timeout", async () => {
    const root = makeTempDir();
    const res = await runSandboxedCommand({
      command: "node",
      args: ["-e", "setTimeout(() => {}, 5000)"],
      cwd: root,
      allowedRoots: [root],
      timeoutMs: 200,
      forceAllowlist: true,
    });
    assert.equal(res.timedOut, true);
  });

  it("builds bwrap args with writable /tmp and allowedRoots BEFORE secret --tmpfs overlays", () => {
    const home = makeTempDir();
    const sshDir = path.join(home, ".ssh");
    fs.mkdirSync(sshDir, { recursive: true });
    const envDir = path.join(home, ".cloudflared");
    fs.mkdirSync(envDir, { recursive: true });

    const bwrapArgs = buildBwrapArgs({
      homeDir: home,
      safeCwd: home,
      allowedRoots: [home],
      safeEnv: { PATH: "/usr/bin", HOME: home },
      command: "ls",
      args: ["-la"],
    });

    const roIdx = bwrapArgs.indexOf("--ro-bind");
    const tmpBindIdx = bwrapArgs.indexOf("/tmp");
    const homeBindIdx = bwrapArgs.indexOf(home);
    const tmpfsIdx = bwrapArgs.indexOf("--tmpfs");

    assert.equal(roIdx, 0);
    assert(tmpBindIdx > roIdx);
    assert(homeBindIdx > roIdx);
    assert(tmpfsIdx > homeBindIdx);
    assert(bwrapArgs.includes(sshDir));
    assert(bwrapArgs.includes(envDir));
  });
});
