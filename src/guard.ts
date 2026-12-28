import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BLOCKED_DIR_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".cloudflared"]);
const BLOCKED_CONFIG_SUBDIRS = [".config/sops", ".config/agy-mcp-bridge"];
const BLOCKED_ABS_PREFIXES = ["/etc", "/root", "/proc", "/sys"];

const BLOCKED_SHELLS_AND_DANGEROUS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "csh",
  "tcsh",
  "ksh",
  "sudo",
  "su",
  "doas",
  "mkfs",
  "dd",
  "shutdown",
  "reboot",
  "poweroff",
  "halt",
  "systemctl",
  "mount",
  "umount",
]);

const ALLOWLIST_BINARIES = new Set([
  "git",
  "ls",
  "rg",
  "grep",
  "find",
  "cat",
  "head",
  "tail",
  "wc",
  "pwd",
  "echo",
  "node",
  "npm",
  "pnpm",
  "npx",
  "python3",
  "pytest",
  "uv",
  "mkdir",
  "cp",
  "mv",
  "rm",
  "touch",
  "which",
  "uname",
  "df",
  "free",
  "ps",
  "agy",
  "gh",
  "curl",
]);

const SAFE_ENV_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TERM",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
];

let cachedBwrapAvailable: boolean | null = null;

export function expandHome(inputPath: string): string {
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/")) return path.join(os.homedir(), inputPath.slice(2));
  return inputPath;
}

export function isBlockedCredentialPath(resolvedPath: string): boolean {
  const normalized = path.resolve(resolvedPath);

  for (const prefix of BLOCKED_ABS_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(prefix + path.sep)) {
      return true;
    }
  }

  const segments = normalized.split(path.sep);
  for (const seg of segments) {
    if (BLOCKED_DIR_SEGMENTS.has(seg)) return true;
  }

  const slashPath = normalized.replace(/\\/g, "/");
  for (const sub of BLOCKED_CONFIG_SUBDIRS) {
    if (slashPath.includes(`/${sub}/`) || slashPath.endsWith(`/${sub}`)) {
      return true;
    }
  }

  const base = path.basename(normalized).toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (base.endsWith(".pem") || base.endsWith(".key")) return true;
  if (base === "keys.txt" && slashPath.includes("/sops/")) return true;

  return false;
}

function resolveWithParents(absPath: string): string {
  const tail: string[] = [];
  let cursor = path.resolve(absPath);

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }

  let base = cursor;
  if (fs.existsSync(cursor)) {
    base = fs.realpathSync(cursor);
  }
  return tail.length > 0 ? path.join(base, ...tail) : base;
}

export function assertAllowedPath(
  targetPath: string,
  allowedRoots: string[],
  opts?: { allowNonExistent?: boolean },
): string {
  if (!targetPath || typeof targetPath !== "string") {
    throw new Error("Path must be a non-empty string");
  }
  const expanded = path.resolve(expandHome(targetPath));

  // Check lexical path first so blocked paths cannot sneak past non-existent checks.
  if (isBlockedCredentialPath(expanded)) {
    throw new Error(`Access denied: blocked sensitive path "${targetPath}"`);
  }

  let resolved: string;
  if (fs.existsSync(expanded)) {
    resolved = fs.realpathSync(expanded);
  } else if (opts?.allowNonExistent) {
    resolved = resolveWithParents(expanded);
  } else {
    throw new Error(`Path does not exist: "${targetPath}"`);
  }

  if (isBlockedCredentialPath(resolved)) {
    throw new Error(`Access denied: resolves to blocked sensitive path "${targetPath}"`);
  }

  const resolvedRoots = allowedRoots.map((r) => {
    const e = path.resolve(expandHome(r));
    return fs.existsSync(e) ? fs.realpathSync(e) : e;
  });

  const insideRoot = resolvedRoots.some(
    (root) => resolved === root || resolved.startsWith(root + path.sep),
  );
  if (!insideRoot) {
    throw new Error(`Access denied: path "${targetPath}" is outside allowedRoots`);
  }

  return resolved;
}

export function probeBwrap(): boolean {
  if (cachedBwrapAvailable !== null) return cachedBwrapAvailable;
  if (!fs.existsSync("/usr/bin/bwrap")) {
    cachedBwrapAvailable = false;
    return false;
  }
  const res = spawnSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", "/bin/true"], {
    stdio: "ignore",
    timeout: 3000,
  });
  cachedBwrapAvailable = res.status === 0;
  return cachedBwrapAvailable;
}

export function buildSafeEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  if (!env.HOME) env.HOME = os.homedir();
  if (!env.PATH) env.PATH = "/usr/local/bin:/usr/bin:/bin";
  if (!env.LANG) env.LANG = "C.UTF-8";
  return env;
}

function checkArgForBlockedPath(arg: string, cwd: string): void {
  if (!arg) return;
  const candidate = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : arg;
  if (!candidate) return;

  // Check absolute, tilde, or relative path-like arguments.
  if (
    candidate.startsWith("~") ||
    candidate.startsWith("/") ||
    candidate.includes(".env") ||
    candidate.includes(".ssh") ||
    candidate.includes(".gnupg") ||
    candidate.includes(".aws") ||
    candidate.includes(".cloudflared") ||
    candidate.includes("sops") ||
    candidate.includes("agy-mcp-bridge") ||
    candidate.endsWith(".pem") ||
    candidate.endsWith(".key")
  ) {
    const expanded = path.resolve(cwd, expandHome(candidate));
    if (isBlockedCredentialPath(expanded)) {
      throw new Error(`Command argument denied: references blocked path "${arg}"`);
    }
    if (fs.existsSync(expanded)) {
      const real = fs.realpathSync(expanded);
      if (isBlockedCredentialPath(real)) {
        throw new Error(`Command argument denied: resolves to blocked path "${arg}"`);
      }
    }
  }
}

export interface RunCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  sandboxMode: "bwrap" | "allowlist";
}

export function buildBwrapArgs(opts: {
  homeDir: string;
  safeCwd: string;
  allowedRoots: string[];
  safeEnv: Record<string, string>;
  command: string;
  args: string[];
}): string[] {
  const bwrapArgs = ["--ro-bind", "/", "/"];
  if (fs.existsSync("/tmp")) {
    bwrapArgs.push("--bind", "/tmp", "/tmp");
  }
  const bound = new Set<string>();
  for (const root of opts.allowedRoots) {
    const expanded = expandHome(root);
    const resolvedRoot = fs.existsSync(expanded)
      ? fs.realpathSync(expanded)
      : path.resolve(expanded);
    if (fs.existsSync(resolvedRoot) && !bound.has(resolvedRoot)) {
      bwrapArgs.push("--bind", resolvedRoot, resolvedRoot);
      bound.add(resolvedRoot);
    }
  }
  if (!bound.has(opts.safeCwd)) {
    bwrapArgs.push("--bind", opts.safeCwd, opts.safeCwd);
  }
  // Overlay --tmpfs AFTER binding home/allowedRoots so secret dirs stay invisible.
  for (const rel of [
    ".ssh",
    ".gnupg",
    ".aws",
    ".cloudflared",
    ".config/sops",
    ".config/agy-mcp-bridge",
  ]) {
    const full = path.join(opts.homeDir, rel);
    if (fs.existsSync(full)) {
      bwrapArgs.push("--tmpfs", full);
    }
  }
  bwrapArgs.push("--clearenv");
  for (const [k, v] of Object.entries(opts.safeEnv)) {
    bwrapArgs.push("--setenv", k, v);
  }
  bwrapArgs.push("--chdir", opts.safeCwd, "--die-with-parent", "--", opts.command, ...opts.args);
  return bwrapArgs;
}

export async function runSandboxedCommand(opts: {
  command: string;
  args?: string[];
  cwd: string;
  allowedRoots: string[];
  timeoutMs?: number;
  maxBytes?: number;
  forceAllowlist?: boolean;
}): Promise<RunCommandResult> {
  const safeCwd = assertAllowedPath(opts.cwd, opts.allowedRoots);
  const args = opts.args ?? [];
  const baseCmd = path.basename(opts.command);

  if (BLOCKED_SHELLS_AND_DANGEROUS.has(baseCmd) || baseCmd.startsWith("mkfs.")) {
    throw new Error(`Command denied by safety policy: "${opts.command}"`);
  }

  for (const arg of args) {
    checkArgForBlockedPath(arg, safeCwd);
  }

  if (baseCmd === "rm") {
    const home = os.homedir();
    for (const arg of args) {
      if (arg.startsWith("-")) continue;
      const target = path.resolve(safeCwd, expandHome(arg));
      if (target === "/" || target === home) {
        throw new Error(`Dangerous rm target denied: "${arg}"`);
      }
    }
  }

  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 30_000, 100), 120_000);
  const maxBytes = Math.min(Math.max(opts.maxBytes ?? 65_536, 1024), 262_144);
  const safeEnv = buildSafeEnv();

  const useBwrap = !opts.forceAllowlist && probeBwrap();
  const sandboxMode: "bwrap" | "allowlist" = useBwrap ? "bwrap" : "allowlist";

  let execBin: string;
  let execArgs: string[];

  if (useBwrap) {
    execBin = "/usr/bin/bwrap";
    execArgs = buildBwrapArgs({
      homeDir: os.homedir(),
      safeCwd,
      allowedRoots: opts.allowedRoots,
      safeEnv,
      command: opts.command,
      args,
    });
  } else {
    if (!ALLOWLIST_BINARIES.has(baseCmd)) {
      throw new Error(
        `Command "${baseCmd}" not permitted in fail-closed allowlist mode (bwrap unavailable)`,
      );
    }
    execBin = opts.command;
    execArgs = args;
  }

  return new Promise<RunCommandResult>((resolve, reject) => {
    const child = spawn(execBin, execArgs, {
      cwd: safeCwd,
      env: safeEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdoutBuf: Buffer = Buffer.alloc(0);
    let stderrBuf: Buffer = Buffer.alloc(0);
    let timedOut = false;

    const appendCap = (cur: Buffer, chunk: Buffer): Buffer => {
      if (cur.length >= maxBytes) return cur;
      const remaining = maxBytes - cur.length;
      return Buffer.concat([cur, chunk.subarray(0, remaining)]);
    };

    child.stdout?.on("data", (d: Buffer) => {
      stdoutBuf = appendCap(stdoutBuf, d);
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderrBuf = appendCap(stderrBuf, d);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout: stdoutBuf.toString("utf8"),
        stderr: stderrBuf.toString("utf8"),
        timedOut,
        sandboxMode,
      });
    });
  });
}
