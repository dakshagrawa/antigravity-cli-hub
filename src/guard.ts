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

// Non-exec utilities safe enough for fail-closed fallback when bwrap is unavailable.
const SAFE_ALLOWLIST_BINARIES = new Set([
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
  "stat",
  "realpath",
  "dirname",
  "basename",
  "sort",
  "uniq",
  "diff",
  "git",
]);

// General-purpose interpreters/executors that require bwrap isolation unless explicitly opted in.
const UNSANDBOXED_EXTRA_BINARIES = new Set([
  "node",
  "npm",
  "pnpm",
  "npx",
  "python3",
  "pytest",
  "uv",
  "agy",
  "gh",
  "curl",
]);

const FIND_BLOCKED_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprintf",
  "-fls",
]);

const GIT_BLOCKED_FLAGS = new Set([
  "-c",
  "--config-env",
  "--exec-path",
  "--upload-pack",
  "--receive-pack",
  "--git-dir",
  "--work-tree",
]);

const GIT_READ_ONLY_CONFIG_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
  "--show-origin",
  "--show-scope",
]);

const BWRAP_RO_SYSTEM_PATHS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/etc",
  "/opt",
  "/var",
  "/run",
  "/sys",
];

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
  "HYPERFRAMES_BROWSER_PATH",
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

export interface DirectoryEntryItem {
  name: string;
  type: "file" | "dir" | "other";
  size?: number;
  modifiedAt: string;
}

export interface ListDirectoryResult {
  path: string;
  count: number;
  totalCount: number;
  offset: number;
  hasMore: boolean;
  items: DirectoryEntryItem[];
}

function buildNameMatcher(query: string): (name: string) => boolean {
  const trimmed = query.trim();
  if (!trimmed) return () => true;
  if (trimmed.includes("*") || trimmed.includes("?")) {
    const escaped = trimmed
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    const re = new RegExp(`^${escaped}$`, "i");
    return (name) => re.test(name);
  }
  const needle = trimmed.toLowerCase();
  return (name) => name.toLowerCase().includes(needle);
}

export function listAllowedDirectory(opts: {
  target?: string;
  allowedRoots: string[];
  includeHidden?: boolean;
  type?: "all" | "dir" | "file";
  query?: string;
  sort?: "name" | "modified";
  offset?: number;
  maxEntries?: number;
}): ListDirectoryResult {
  const dir = assertAllowedPath(opts.target ?? opts.allowedRoots[0], opts.allowedRoots);
  const includeHidden = opts.includeHidden === true;
  const kindFilter = opts.type ?? "all";
  const sortMode = opts.sort ?? "name";
  const offset = Math.max(Math.floor(opts.offset ?? 0), 0);
  const maxEntries = Math.min(Math.max(Math.floor(opts.maxEntries ?? 100), 1), 200);
  const matcher = opts.query ? buildNameMatcher(opts.query) : () => true;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const collected: Array<DirectoryEntryItem & { mtimeMs: number }> = [];

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (isBlockedCredentialPath(full)) continue;
    if (!includeHidden && entry.name.startsWith(".")) continue;
    if (!matcher(entry.name)) continue;

    let st: fs.Stats;
    try {
      st = fs.statSync(full);
    } catch {
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
    }

    const kind: "file" | "dir" | "other" = st.isDirectory()
      ? "dir"
      : st.isFile()
        ? "file"
        : "other";
    if (kindFilter !== "all" && kind !== kindFilter) continue;

    const item: DirectoryEntryItem & { mtimeMs: number } = {
      name: entry.name,
      type: kind,
      modifiedAt: new Date(st.mtimeMs).toISOString(),
      mtimeMs: st.mtimeMs,
    };
    if (kind === "file") {
      item.size = st.size;
    }
    collected.push(item);
  }

  collected.sort((a, b) => {
    if (sortMode === "modified" && b.mtimeMs !== a.mtimeMs) {
      return b.mtimeMs - a.mtimeMs;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  const totalCount = collected.length;
  const page = collected.slice(offset, offset + maxEntries).map(({ mtimeMs: _m, ...rest }) => rest);
  return {
    path: dir,
    count: page.length,
    totalCount,
    offset,
    hasMore: offset + page.length < totalCount,
    items: page,
  };
}

export function probeBwrap(): boolean {
  if (cachedBwrapAvailable !== null) return cachedBwrapAvailable;
  if (!fs.existsSync("/usr/bin/bwrap")) {
    cachedBwrapAvailable = false;
    return false;
  }
  const res = spawnSync(
    "/usr/bin/bwrap",
    ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/dev/shm", "/bin/true"],
    {
      stdio: "ignore",
      timeout: 3000,
    },
  );
  cachedBwrapAvailable = res.status === 0;
  return cachedBwrapAvailable;
}

const SECRET_ENV_KEY_RE = /(?:TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AUTH)/i;

export function buildSafeEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    if (SECRET_ENV_KEY_RE.test(key)) continue;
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

function validateAllowlistArgs(
  baseCmd: string,
  args: string[],
  safeCwd: string,
  allowedRoots: string[],
  allowUnsandboxed: boolean,
): void {
  if (baseCmd === "find") {
    for (const arg of args) {
      if (FIND_BLOCKED_FLAGS.has(arg)) {
        throw new Error(
          `Command argument denied in allowlist mode: "find ${arg}" is blocked without bwrap`,
        );
      }
    }
  }

  if (baseCmd === "git") {
    for (const arg of args) {
      if (
        GIT_BLOCKED_FLAGS.has(arg) ||
        arg.startsWith("--config-env=") ||
        arg.startsWith("--exec-path=") ||
        arg.startsWith("--upload-pack=") ||
        arg.startsWith("--receive-pack=") ||
        arg.startsWith("--git-dir=") ||
        arg.startsWith("--work-tree=")
      ) {
        throw new Error(
          `Command argument denied in allowlist mode: "git ${arg}" is blocked without bwrap`,
        );
      }
    }
    const firstNonFlag = args.find((a) => !a.startsWith("-"));
    if (firstNonFlag === "config") {
      const configIdx = args.indexOf("config");
      const tail = args.slice(configIdx + 1);
      const isReadOnly = tail.some((t) => GIT_READ_ONLY_CONFIG_FLAGS.has(t));
      if (!isReadOnly) {
        throw new Error(
          'Command argument denied in allowlist mode: mutating "git config" is blocked without bwrap',
        );
      }
    }
  }

  if (!allowUnsandboxed) {
    const resolvedPermitted = [
      ...allowedRoots.map((r) => {
        const e = path.resolve(expandHome(r));
        return fs.existsSync(e) ? fs.realpathSync(e) : e;
      }),
      fs.existsSync("/tmp") ? fs.realpathSync("/tmp") : "/tmp",
    ];
    for (const arg of args) {
      if (!arg || arg.startsWith("-")) continue;
      const looksLikePath =
        arg.startsWith("/") || arg.startsWith("~") || /(^|[\\/])\.\.([\\/]|$)/.test(arg);
      if (!looksLikePath) continue;
      const expanded = path.resolve(safeCwd, expandHome(arg));
      const resolved = fs.existsSync(expanded) ? fs.realpathSync(expanded) : resolveWithParents(expanded);
      const ok = resolvedPermitted.some(
        (root) => resolved === root || resolved.startsWith(root + path.sep),
      );
      if (!ok) {
        throw new Error(
          `Command argument denied in allowlist mode: path "${arg}" is outside allowedRoots`,
        );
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

export interface PreparedCommand {
  execBin: string;
  execArgs: string[];
  safeCwd: string;
  safeEnv: Record<string, string>;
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
  // Keep bwrap's root tmpfs owned by the current UID (not nobody:nogroup)
  // so tools checking parent-dir ownership on /home work cleanly.
  const bwrapArgs: string[] = [];

  for (const sysPath of BWRAP_RO_SYSTEM_PATHS) {
    try {
      const st = fs.lstatSync(sysPath);
      if (st.isSymbolicLink()) {
        bwrapArgs.push("--symlink", fs.readlinkSync(sysPath), sysPath);
      } else {
        bwrapArgs.push("--ro-bind", sysPath, sysPath);
      }
    } catch {
      // path does not exist on this host
    }
  }

  bwrapArgs.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/dev/shm");

  const bound = new Set<string>();
  if (fs.existsSync("/tmp")) {
    const resolvedTmp = fs.realpathSync("/tmp");
    bwrapArgs.push("--bind", "/tmp", "/tmp");
    bound.add(resolvedTmp);
    bound.add("/tmp");
  }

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
    bound.add(opts.safeCwd);
  }

  // Overlay --tmpfs AFTER binding home/allowedRoots so secret dirs stay invisible.
  const boundList = Array.from(bound);
  for (const rel of [
    ".ssh",
    ".gnupg",
    ".aws",
    ".cloudflared",
    ".config/sops",
    ".config/agy-mcp-bridge",
  ]) {
    const full = path.join(opts.homeDir, rel);
    const insideBound = boundList.some((b) => full === b || full.startsWith(b + path.sep));
    if (insideBound && fs.existsSync(full)) {
      bwrapArgs.push("--tmpfs", full);
    }
  }

  // Lock the root tmpfs and parent dirs like /home read-only while keeping
  // bound allowedRoots, /tmp, and /dev/shm writable.
  bwrapArgs.push("--remount-ro", "/");
  bwrapArgs.push("--clearenv");
  for (const [k, v] of Object.entries(opts.safeEnv)) {
    bwrapArgs.push("--setenv", k, v);
  }
  bwrapArgs.push("--chdir", opts.safeCwd, "--die-with-parent", "--", opts.command, ...opts.args);
  return bwrapArgs;
}

export function prepareSandboxedCommand(opts: {
  command: string;
  args?: string[];
  cwd: string;
  allowedRoots: string[];
  forceAllowlist?: boolean;
  allowUnsandboxedCommands?: boolean;
}): PreparedCommand {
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

  const safeEnv = buildSafeEnv();
  const useBwrap = !opts.forceAllowlist && probeBwrap();
  const sandboxMode: "bwrap" | "allowlist" = useBwrap ? "bwrap" : "allowlist";

  if (useBwrap) {
    return {
      execBin: "/usr/bin/bwrap",
      execArgs: buildBwrapArgs({
        homeDir: os.homedir(),
        safeCwd,
        allowedRoots: opts.allowedRoots,
        safeEnv,
        command: opts.command,
        args,
      }),
      safeCwd,
      safeEnv,
      sandboxMode,
    };
  }

  const allowUnsandboxed = opts.allowUnsandboxedCommands === true;
  if (!SAFE_ALLOWLIST_BINARIES.has(baseCmd)) {
    if (allowUnsandboxed && UNSANDBOXED_EXTRA_BINARIES.has(baseCmd)) {
      // Explicit opt-in for unsandboxed interpreters/executors
    } else if (UNSANDBOXED_EXTRA_BINARIES.has(baseCmd)) {
      throw new Error(
        `Command "${baseCmd}" requires bwrap sandboxing (unavailable on this host). Install/enable bubblewrap or set allowUnsandboxedCommands=true in config.json.`,
      );
    } else {
      throw new Error(
        `Command "${baseCmd}" not permitted in fail-closed allowlist mode (bwrap unavailable)`,
      );
    }
  }

  validateAllowlistArgs(baseCmd, args, safeCwd, opts.allowedRoots, allowUnsandboxed);

  return {
    execBin: opts.command,
    execArgs: args,
    safeCwd,
    safeEnv,
    sandboxMode,
  };
}

export async function runSandboxedCommand(opts: {
  command: string;
  args?: string[];
  cwd: string;
  allowedRoots: string[];
  timeoutMs?: number;
  maxTimeoutMs?: number;
  maxBytes?: number;
  forceAllowlist?: boolean;
  allowUnsandboxedCommands?: boolean;
}): Promise<RunCommandResult> {
  const prepared = prepareSandboxedCommand(opts);
  const maxTimeout = Math.min(Math.max(opts.maxTimeoutMs ?? 120_000, 100), 3_600_000);
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 30_000, 100), maxTimeout);
  const maxBytes = Math.min(Math.max(opts.maxBytes ?? 65_536, 1024), 262_144);

  return new Promise<RunCommandResult>((resolve, reject) => {
    const child = spawn(prepared.execBin, prepared.execArgs, {
      cwd: prepared.safeCwd,
      env: prepared.safeEnv,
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
        sandboxMode: prepared.sandboxMode,
      });
    });
  });
}
