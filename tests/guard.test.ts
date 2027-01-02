import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  assertAllowedPath,
  buildBwrapArgs,
  buildSafeEnv,
  listAllowedDirectory,
  probeBwrap,
  runSandboxedCommand,
} from "../src/guard.js";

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

describe("listAllowedDirectory", () => {
  it("hides dotfiles by default, supports includeHidden, always blocks credentials", () => {
    const root = makeTempDir();
    fs.writeFileSync(path.join(root, "alpha.txt"), "a");
    fs.mkdirSync(path.join(root, "projects"));
    fs.writeFileSync(path.join(root, ".hidden"), "h");
    fs.writeFileSync(path.join(root, ".env"), "SECRET=1");
    fs.mkdirSync(path.join(root, ".ssh"));
    fs.writeFileSync(path.join(root, "private.key"), "k");
    fs.symlinkSync(path.join(root, "does-not-exist"), path.join(root, "broken-link"));

    const def = listAllowedDirectory({ target: root, allowedRoots: [root] });
    const defNames = def.items.map((i) => i.name);
    assert.equal(defNames.includes(".hidden"), false);
    assert.equal(defNames.includes(".env"), false);
    assert.equal(defNames.includes(".ssh"), false);
    assert.equal(defNames.includes("private.key"), false);
    assert.equal(defNames.includes("alpha.txt"), true);
    assert.equal(defNames.includes("projects"), true);
    assert.equal(defNames.includes("broken-link"), true);

    const hidden = listAllowedDirectory({
      target: root,
      allowedRoots: [root],
      includeHidden: true,
    });
    const hiddenNames = hidden.items.map((i) => i.name);
    assert.equal(hiddenNames.includes(".hidden"), true);
    assert.equal(hiddenNames.includes(".env"), false);
    assert.equal(hiddenNames.includes(".ssh"), false);
    assert.equal(hiddenNames.includes("private.key"), false);
  });

  it("supports type, query (substring and glob), sort modified, and pagination", () => {
    const root = makeTempDir();
    const older = path.join(root, "a-old.log");
    const newer = path.join(root, "z-new.log");
    const note = path.join(root, "notes.txt");
    fs.writeFileSync(older, "1");
    fs.writeFileSync(newer, "2");
    fs.writeFileSync(note, "3");
    fs.mkdirSync(path.join(root, "dir-one"));
    fs.utimesSync(older, new Date("2025-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"));
    fs.utimesSync(newer, new Date("2026-06-01T00:00:00Z"), new Date("2026-06-01T00:00:00Z"));
    fs.utimesSync(note, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));

    const dirs = listAllowedDirectory({ target: root, allowedRoots: [root], type: "dir" });
    assert.deepEqual(dirs.items.map((i) => i.name), ["dir-one"]);

    const glob = listAllowedDirectory({ target: root, allowedRoots: [root], query: "*.log" });
    assert.deepEqual(glob.items.map((i) => i.name), ["a-old.log", "z-new.log"]);

    const sub = listAllowedDirectory({ target: root, allowedRoots: [root], query: "NOTE" });
    assert.deepEqual(sub.items.map((i) => i.name), ["notes.txt"]);

    const byMod = listAllowedDirectory({
      target: root,
      allowedRoots: [root],
      type: "file",
      sort: "modified",
    });
    assert.deepEqual(byMod.items.map((i) => i.name), ["z-new.log", "notes.txt", "a-old.log"]);

    const page1 = listAllowedDirectory({
      target: root,
      allowedRoots: [root],
      type: "file",
      sort: "name",
      offset: 0,
      maxEntries: 2,
    });
    assert.equal(page1.totalCount, 3);
    assert.equal(page1.count, 2);
    assert.equal(page1.hasMore, true);
    assert.deepEqual(page1.items.map((i) => i.name), ["a-old.log", "notes.txt"]);

    const page2 = listAllowedDirectory({
      target: root,
      allowedRoots: [root],
      type: "file",
      sort: "name",
      offset: 2,
      maxEntries: 2,
    });
    assert.equal(page2.totalCount, 3);
    assert.equal(page2.count, 1);
    assert.equal(page2.hasMore, false);
    assert.deepEqual(page2.items.map((i) => i.name), ["z-new.log"]);
  });
});

describe("buildSafeEnv", () => {
  it("passes HYPERFRAMES_BROWSER_PATH while stripping secret env vars", () => {
    process.env.HYPERFRAMES_BROWSER_PATH = "/opt/test-chrome";
    process.env.ANTIGRAVITY_CSRF_TOKEN = "super-secret-token";
    process.env.MY_API_SECRET = "s";
    process.env.SIGNING_KEY = "k";
    process.env.DB_PASSWORD = "p";
    process.env.CLOUD_CREDENTIAL = "c";
    process.env.OAUTH_HEADER = "a";
    try {
      const env = buildSafeEnv();
      assert.equal(env.HYPERFRAMES_BROWSER_PATH, "/opt/test-chrome");
      assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, undefined);
      assert.equal(env.MY_API_SECRET, undefined);
      assert.equal(env.SIGNING_KEY, undefined);
      assert.equal(env.DB_PASSWORD, undefined);
      assert.equal(env.CLOUD_CREDENTIAL, undefined);
      assert.equal(env.OAUTH_HEADER, undefined);
    } finally {
      delete process.env.HYPERFRAMES_BROWSER_PATH;
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      delete process.env.MY_API_SECRET;
      delete process.env.SIGNING_KEY;
      delete process.env.DB_PASSWORD;
      delete process.env.CLOUD_CREDENTIAL;
      delete process.env.OAUTH_HEADER;
    }
  });
});

describe("runSandboxedCommand allowlist hardening", () => {
  it("allows basic safe commands and rejects shells, sudo, and blocked paths", async () => {
    const root = makeTempDir();
    const res = await runSandboxedCommand({
      command: "echo",
      args: ["safe-ok"],
      cwd: root,
      allowedRoots: [root],
      forceAllowlist: true,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.sandboxMode, "allowlist");
    assert.equal(res.stdout.trim(), "safe-ok");

    const findRes = await runSandboxedCommand({
      command: "find",
      args: [".", "-maxdepth", "1"],
      cwd: root,
      allowedRoots: [root],
      forceAllowlist: true,
    });
    assert.equal(findRes.exitCode, 0);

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

  it("blocks interpreters, find -exec, git -c, and outside paths in default allowlist mode", async () => {
    const root = makeTempDir();

    for (const [cmd, args] of [
      ["python3", ["-c", "import subprocess; print(1)"]],
      ["node", ["-e", "console.log(1)"]],
      ["node", ["script.js"]],
      ["npm", ["--version"]],
      ["npx", ["--version"]],
      ["uv", ["--version"]],
      ["curl", ["https://example.com"]],
    ] as Array<[string, string[]]>) {
      await assert.rejects(
        runSandboxedCommand({ command: cmd, args, cwd: root, allowedRoots: [root], forceAllowlist: true }),
        /requires bwrap sandboxing/,
        `Expected ${cmd} to be rejected in default allowlist mode`,
      );
    }

    await assert.rejects(
      runSandboxedCommand({
        command: "find",
        args: [".", "-exec", "echo", "{}", ";"],
        cwd: root,
        allowedRoots: [root],
        forceAllowlist: true,
      }),
      /find -exec/,
    );
    await assert.rejects(
      runSandboxedCommand({
        command: "git",
        args: ["-c", "core.sshCommand=id", "status"],
        cwd: root,
        allowedRoots: [root],
        forceAllowlist: true,
      }),
      /git -c/,
    );
    await assert.rejects(
      runSandboxedCommand({
        command: "git",
        args: ["config", "core.pager", "cat"],
        cwd: root,
        allowedRoots: [root],
        forceAllowlist: true,
      }),
      /mutating "git config"/,
    );
    await assert.rejects(
      runSandboxedCommand({
        command: "cat",
        args: [path.join(os.homedir(), "outside-not-in-allowed-roots.txt")],
        cwd: root,
        allowedRoots: [root],
        forceAllowlist: true,
      }),
      /outside allowedRoots/,
    );
    await assert.rejects(
      runSandboxedCommand({
        command: "cat",
        args: ["../../../../usr/share/doc"],
        cwd: root,
        allowedRoots: [root],
        forceAllowlist: true,
      }),
      /outside allowedRoots/,
    );
  });

  it("allows interpreters only when allowUnsandboxedCommands is explicitly true, while stripping secrets and enforcing timeout", async () => {
    const root = makeTempDir();
    process.env.ANTIGRAVITY_CSRF_TOKEN = "super-secret-token";
    try {
      const res = await runSandboxedCommand({
        command: "node",
        args: ["-e", "console.log(process.env.ANTIGRAVITY_CSRF_TOKEN ?? 'STRIPPED')"],
        cwd: root,
        allowedRoots: [root],
        forceAllowlist: true,
        allowUnsandboxedCommands: true,
      });
      assert.equal(res.exitCode, 0);
      assert.equal(res.stdout.trim(), "STRIPPED");
    } finally {
      delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    }

    const timedOut = await runSandboxedCommand({
      command: "node",
      args: ["-e", "setTimeout(() => {}, 5000)"],
      cwd: root,
      allowedRoots: [root],
      timeoutMs: 200,
      forceAllowlist: true,
      allowUnsandboxedCommands: true,
    });
    assert.equal(timedOut.timedOut, true);
  });
});

describe("bwrap isolation and mounts", () => {
  it("builds bwrap args with /dev, /proc, /dev/shm, user-owned root, secret overlays AFTER allowedRoots, and --remount-ro /", () => {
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

    assert.equal(bwrapArgs.includes("/dev"), true);
    assert.equal(bwrapArgs.includes("--dev"), true);
    assert.equal(bwrapArgs.includes("--proc"), true);
    assert.equal(bwrapArgs.includes("/proc"), true);
    assert.equal(bwrapArgs.includes("/dev/shm"), true);
    assert.equal(bwrapArgs.includes("--remount-ro"), true);
    // Must not ro-bind / directly (which causes nobody:nogroup ownership on /home).
    for (let i = 0; i < bwrapArgs.length - 1; i++) {
      assert.notEqual(
        `${bwrapArgs[i]} ${bwrapArgs[i + 1]}`,
        "--ro-bind /",
      );
    }

    const homeBindIdx = bwrapArgs.indexOf(home);
    const sshOverlayIdx = bwrapArgs.indexOf(sshDir);
    const cfOverlayIdx = bwrapArgs.indexOf(envDir);
    const remountIdx = bwrapArgs.indexOf("--remount-ro");

    assert(homeBindIdx >= 0);
    assert(sshOverlayIdx > homeBindIdx);
    assert(cfOverlayIdx > homeBindIdx);
    assert(remountIdx > sshOverlayIdx);
  });

  it("supports detached node spawn, writable /dev/shm, read-only user-owned /, and hidden secret dirs inside live bwrap", async (t) => {
    if (!probeBwrap()) {
      t.skip("bwrap unavailable in this environment");
      return;
    }

    const fakeHome = makeTempDir();
    const sshDir = path.join(fakeHome, ".ssh");
    fs.mkdirSync(sshDir, { recursive: true });
    fs.writeFileSync(path.join(sshDir, "id_rsa"), "PRIVATE");

    const roots = [fakeHome];
    const nodeReal = fs.realpathSync(process.execPath);
    if (!["/usr", "/bin", "/sbin", "/opt"].some((p) => nodeReal.startsWith(p + "/"))) {
      roots.push(path.dirname(path.dirname(nodeReal)));
    }

    const script = [
      'const fs = require("fs");',
      'const { spawn } = require("child_process");',
      'const rootStat = fs.lstatSync("/");',
      'const myUid = process.getuid();',
      'if (rootStat.uid !== myUid) throw new Error("root uid mismatch: " + rootStat.uid);',
      'if (fs.existsSync("/home")) {',
      '  const homeStat = fs.lstatSync("/home");',
      '  if (homeStat.uid !== myUid) throw new Error("home uid mismatch: " + homeStat.uid);',
      '  let homeRo = false; try { fs.writeFileSync("/home/.should-fail", "x"); } catch { homeRo = true; }',
      '  if (!homeRo) throw new Error("/home was writable");',
      '}',
      'fs.accessSync("/dev/shm", fs.constants.W_OK);',
      'let rootRo = false; try { fs.writeFileSync("/should-fail", "x"); } catch { rootRo = true; }',
      'if (!rootRo) throw new Error("/ was writable");',
      'const c = spawn(process.execPath, ["-v"], { detached: true, stdio: ["ignore", "pipe", "pipe"] });',
      'let out = "";',
      'c.on("error", (e) => { console.error(e); process.exit(2); });',
      'c.stdout.on("data", (d) => { out += d.toString(); });',
      'c.on("close", (code) => { console.log("OK:" + code + ":" + out.trim()); process.exit(code || 0); });',
    ].join(" ");

    const res = await runSandboxedCommand({
      command: process.execPath,
      args: ["-e", script],
      cwd: fakeHome,
      allowedRoots: roots,
    });
    assert.equal(res.sandboxMode, "bwrap");
    assert.equal(res.exitCode, 0, res.stderr);
    assert.match(res.stdout, /OK:0:v\d+/);
  });
});
