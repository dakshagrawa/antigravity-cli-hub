import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { type BridgeConfig, DEFAULT_ALLOWED_REDIRECT_URIS } from "../src/config.js";
import {
  applySettingValue,
  formatDuration,
  getSettingValue,
  parseDurationMs,
  runSettingsMenu,
} from "../src/settings.js";

function makeConfig(overrides?: Partial<BridgeConfig>): BridgeConfig {
  return {
    host: "127.0.0.1",
    port: 9122,
    publicBaseUrl: "http://127.0.0.1:9122",
    allowedRoots: [os.homedir()],
    maxConcurrentAgyJobs: 2,
    agyTurnTimeoutMs: 600_000,
    agyMaxMode: "accept-edits",
    agySandbox: false,
    sessionScope: "allowed_roots",
    maxCommandTimeoutSeconds: 900,
    maxConcurrentCommandJobs: 2,
    allowUnsandboxedCommands: false,
    cfAccessTeam: "",
    cfAccessAud: "",
    allowedRedirectUris: [...DEFAULT_ALLOWED_REDIRECT_URIS],
    configDir: "/tmp/agy-test-config",
    stateDir: "/tmp/agy-test-state",
    ...overrides,
  };
}

async function runMenuScript(
  config: BridgeConfig,
  answers: string[],
  deps?: Partial<Parameters<typeof runSettingsMenu>[1]>,
) {
  const input = new PassThrough();
  const output = new PassThrough();
  let capturedOutput = "";
  output.on("data", (chunk) => {
    capturedOutput += chunk.toString();
  });

  let idx = 0;
  let feedTimer: NodeJS.Timeout | undefined;
  const feedNext = () => {
    if (idx < answers.length) {
      input.write(answers[idx++] + "\n");
      feedTimer = setTimeout(feedNext, 5);
    }
  };
  feedTimer = setTimeout(feedNext, 5);

  const result = await runSettingsMenu(config, {
    input,
    output,
    useColor: false,
    ...deps,
  });
  if (feedTimer) clearTimeout(feedTimer);
  input.end();
  return { result, output: capturedOutput };
}

describe("duration helpers", () => {
  it("formats durations cleanly", () => {
    assert.equal(formatDuration(600_000), "10m");
    assert.equal(formatDuration(90_000), "1m 30s");
    assert.equal(formatDuration(45_000), "45s");
    assert.equal(formatDuration(3_600_000), "1h");
    assert.equal(formatDuration(3_660_000), "1h 1m");
  });

  it("parses suffixed and bare durations with bounds", () => {
    assert.deepEqual(parseDurationMs("10m"), { ok: true, value: 600_000 });
    assert.deepEqual(parseDurationMs("1.5m"), { ok: true, value: 90_000 });
    assert.deepEqual(parseDurationMs("300s"), { ok: true, value: 300_000 });
    assert.deepEqual(parseDurationMs("600000"), { ok: true, value: 600_000 });
    assert.deepEqual(parseDurationMs("15", "minutes"), { ok: true, value: 900_000 });
    assert.deepEqual(parseDurationMs("1h"), { ok: true, value: 3_600_000 });
    assert.equal(parseDurationMs("5s").ok, false);
    assert.equal(parseDurationMs("2h").ok, false);
    assert.equal(parseDurationMs("not-a-duration").ok, false);
  });
});

describe("applySettingValue", () => {
  it("validates maxConcurrentAgyJobs and warns above 4", () => {
    const cfg = makeConfig();
    assert.deepEqual(applySettingValue(cfg, "maxConcurrentAgyJobs", "1"), { ok: true, value: 1, warning: undefined });
    assert.equal(cfg.maxConcurrentAgyJobs, 1);

    const high = applySettingValue(cfg, "maxConcurrentAgyJobs", "6");
    assert.equal(high.ok, true);
    assert.match(high.ok ? high.warning ?? "" : "", /RAM and CPU/);
    assert.equal(cfg.maxConcurrentAgyJobs, 6);

    assert.equal(applySettingValue(cfg, "maxConcurrentAgyJobs", "0").ok, false);
    assert.equal(applySettingValue(cfg, "maxConcurrentAgyJobs", "11").ok, false);
    assert.equal(applySettingValue(cfg, "maxConcurrentAgyJobs", "2.5").ok, false);
    assert.equal(applySettingValue(cfg, "maxConcurrentAgyJobs", "abc").ok, false);
    assert.equal(cfg.maxConcurrentAgyJobs, 6);
  });

  it("validates agyTurnTimeoutMs, agyMaxMode, agySandbox, sessionScope", () => {
    const cfg = makeConfig();
    assert.equal(applySettingValue(cfg, "agyTurnTimeoutMs", "15m").ok, true);
    assert.equal(cfg.agyTurnTimeoutMs, 900_000);
    assert.equal(applySettingValue(cfg, "agyTurnTimeoutMs", "5s").ok, false);
    assert.equal(applySettingValue(cfg, "agyTurnTimeoutMs", "2h").ok, false);

    assert.equal(applySettingValue(cfg, "agyMaxMode", "plan").ok, true);
    assert.equal(cfg.agyMaxMode, "plan");
    assert.equal(applySettingValue(cfg, "agyMaxMode", "accept-edits").ok, true);
    assert.equal(applySettingValue(cfg, "agyMaxMode", "yolo").ok, false);

    assert.equal(applySettingValue(cfg, "agySandbox", "yes").ok, true);
    assert.equal(cfg.agySandbox, true);
    assert.equal(applySettingValue(cfg, "agySandbox", "0").ok, true);
    assert.equal(cfg.agySandbox, false);
    assert.equal(applySettingValue(cfg, "agySandbox", "maybe").ok, false);

    for (const scope of ["allowed_roots", "bridge_only", "all"]) {
      assert.equal(applySettingValue(cfg, "sessionScope", scope).ok, true);
      assert.equal(cfg.sessionScope, scope);
    }
    assert.equal(applySettingValue(cfg, "sessionScope", "invalid").ok, false);
  });

  it("validates allowedRoots with tilde expansion, dedupe, JSON array, and missing warning", () => {
    const cfg = makeConfig();
    const res1 = applySettingValue(cfg, "allowedRoots", `~, ${os.homedir()}, /tmp`);
    assert.equal(res1.ok, true);
    assert.deepEqual(cfg.allowedRoots, [os.homedir(), "/tmp"]);

    const missing = path.join(os.tmpdir(), "agy-nonexistent-root-check-12345");
    const res2 = applySettingValue(cfg, "allowedRoots", JSON.stringify([missing, "/tmp"]));
    assert.equal(res2.ok, true);
    assert.match(res2.ok ? res2.warning ?? "" : "", /does not currently exist/);
    assert.deepEqual(cfg.allowedRoots, [missing, "/tmp"]);

    assert.equal(applySettingValue(cfg, "allowedRoots", "  ").ok, false);
  });

  it("validates port, publicBaseUrl, cfAccessTeam, cfAccessAud, allowedRedirectUris", () => {
    const cfg = makeConfig();
    const portRes = applySettingValue(cfg, "port", "9222");
    assert.equal(portRes.ok, true);
    assert.match(portRes.ok ? portRes.note ?? "" : "", /Cloudflare Tunnel/);
    assert.equal(applySettingValue(cfg, "port", "0").ok, false);
    assert.equal(applySettingValue(cfg, "port", "70000").ok, false);

    const urlRes = applySettingValue(cfg, "publicBaseUrl", "https://example.org///");
    assert.equal(urlRes.ok, true);
    assert.equal(cfg.publicBaseUrl, "https://example.org");
    assert.equal(applySettingValue(cfg, "publicBaseUrl", "ftp://example.org").ok, false);
    assert.equal(applySettingValue(cfg, "publicBaseUrl", "not-a-url").ok, false);

    const teamRes = applySettingValue(cfg, "cfAccessTeam", "https://myteam.cloudflareaccess.com/");
    assert.equal(teamRes.ok, true);
    assert.equal(cfg.cfAccessTeam, "myteam");
    assert.match(teamRes.ok ? teamRes.note ?? "" : "", /Normalized/);
    assert.equal(applySettingValue(cfg, "cfAccessTeam", "").ok, true);
    assert.equal(cfg.cfAccessTeam, "");

    const validAud = "a".repeat(32) + "0123456789abcdef".repeat(2);
    assert.equal(applySettingValue(cfg, "cfAccessAud", validAud).ok, true);
    assert.equal(cfg.cfAccessAud, validAud);
    assert.equal(applySettingValue(cfg, "cfAccessAud", "123e4567-e89b-12d3-a456-426614174000").ok, false);
    assert.equal(applySettingValue(cfg, "cfAccessAud", "").ok, true);
    assert.equal(cfg.cfAccessAud, "");

    assert.equal(
      applySettingValue(cfg, "allowedRedirectUris", "https://example.org/cb, http://127.0.0.1:*").ok,
      true,
    );
    assert.equal(applySettingValue(cfg, "allowedRedirectUris", "javascript:alert(1)").ok, false);
    assert.equal(applySettingValue(cfg, "allowedRedirectUris", "").ok, false);
  });

  it("validates maxCommandTimeoutSeconds, maxConcurrentCommandJobs, and allowUnsandboxedCommands", () => {
    const cfg = makeConfig();
    assert.equal(applySettingValue(cfg, "maxCommandTimeoutSeconds", "1200").ok, true);
    assert.equal(cfg.maxCommandTimeoutSeconds, 1200);
    assert.equal(applySettingValue(cfg, "maxCommandTimeoutSeconds", "10m").ok, true);
    assert.equal(cfg.maxCommandTimeoutSeconds, 600);
    assert.equal(applySettingValue(cfg, "maxCommandTimeoutSeconds", "10").ok, false);
    assert.equal(applySettingValue(cfg, "maxCommandTimeoutSeconds", "5000").ok, false);

    assert.equal(applySettingValue(cfg, "maxConcurrentCommandJobs", "3").ok, true);
    assert.equal(cfg.maxConcurrentCommandJobs, 3);
    const highCmd = applySettingValue(cfg, "maxConcurrentCommandJobs", "5");
    assert.equal(highCmd.ok, true);
    assert.match(highCmd.ok ? highCmd.warning ?? "" : "", /RAM and CPU/);
    assert.equal(applySettingValue(cfg, "maxConcurrentCommandJobs", "0").ok, false);
    assert.equal(applySettingValue(cfg, "maxConcurrentCommandJobs", "11").ok, false);

    const unsandboxedOn = applySettingValue(cfg, "allowUnsandboxedCommands", "true");
    assert.equal(unsandboxedOn.ok, true);
    assert.match(unsandboxedOn.ok ? unsandboxedOn.warning ?? "" : "", /bwrap is unavailable/);
    assert.equal(cfg.allowUnsandboxedCommands, true);
    assert.equal(applySettingValue(cfg, "allowUnsandboxedCommands", "off").ok, true);
    assert.equal(cfg.allowUnsandboxedCommands, false);
    assert.equal(applySettingValue(cfg, "allowUnsandboxedCommands", "maybe").ok, false);
  });

  it("refuses host changes and unknown keys", () => {
    const cfg = makeConfig();
    const res = applySettingValue(cfg, "host", "0.0.0.0");
    assert.equal(res.ok, false);
    assert.equal(cfg.host, "127.0.0.1");
    assert.match(res.ok ? "" : res.error, /locked to 127\.0\.0\.1/);

    assert.equal(applySettingValue(cfg, "nope", "1").ok, false);
    assert.equal(getSettingValue(cfg, "nope").ok, false);
    assert.deepEqual(getSettingValue(cfg, "host"), { ok: true, value: "127.0.0.1" });
  });
});

describe("runSettingsMenu", () => {
  it("edits jobs, toggles sandbox, saves, and restarts active service", async () => {
    const cfg = makeConfig();
    let savedConfig: BridgeConfig | undefined;
    let restarted = false;

    const { result, output } = await runMenuScript(cfg, ["1", "5", "4", "s", "y"], {
      save: (c) => {
        savedConfig = structuredClone(c);
      },
      isServiceActive: () => true,
      restartService: () => {
        restarted = true;
        return true;
      },
      checkHealthz: async () => true,
    });

    assert.equal(result.saved, true);
    assert.equal(result.restarted, true);
    assert.equal(restarted, true);
    assert.equal(savedConfig?.maxConcurrentAgyJobs, 5);
    assert.equal(savedConfig?.agySandbox, true);
    assert.equal(savedConfig?.host, "127.0.0.1");
    assert.match(output, /healthy/);
  });

  it("discards unsaved changes when quitting with n", async () => {
    const cfg = makeConfig();
    let saveCalled = false;

    const { result } = await runMenuScript(cfg, ["3", "2", "q", "n"], {
      save: () => {
        saveCalled = true;
      },
      isServiceActive: () => false,
    });

    assert.equal(result.saved, false);
    assert.equal(saveCalled, false);
    assert.equal(cfg.agyMaxMode, "accept-edits");
    assert.equal(result.config.agyMaxMode, "accept-edits");
  });

  it("adds an allowed root through the submenu and saves", async () => {
    const cfg = makeConfig();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-root-test-"));
    let savedConfig: BridgeConfig | undefined;

    try {
      const { result } = await runMenuScript(cfg, ["6", "a", tmpRoot, "b", "s"], {
        save: (c) => {
          savedConfig = structuredClone(c);
        },
        isServiceActive: () => false,
      });

      assert.equal(result.saved, true);
      assert.equal(savedConfig?.allowedRoots.includes(tmpRoot), true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("CLI config subcommands", () => {
  it("supports config set, config get, and rejects changing host using isolated XDG dirs", () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cli-settings-"));
    const xdgConfig = path.join(tmpBase, "config");
    const xdgState = path.join(tmpBase, "state");
    const cliEntry = path.resolve(process.cwd(), "dist-test", "src", "cli.js");
    const env = { ...process.env, XDG_CONFIG_HOME: xdgConfig, XDG_STATE_HOME: xdgState };

    try {
      const setRes = spawnSync(
        process.execPath,
        [cliEntry, "config", "set", "maxConcurrentAgyJobs", "4"],
        { encoding: "utf8", env },
      );
      assert.equal(setRes.status, 0, setRes.stderr);
      assert.match(setRes.stdout, /maxConcurrentAgyJobs = 4/);

      const configPath = path.join(xdgConfig, "agy-mcp-bridge", "config.json");
      const mode = (fs.statSync(configPath).mode & 0o777).toString(8);
      assert.equal(mode, "600");
      const persisted = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<BridgeConfig>;
      assert.equal(persisted.maxConcurrentAgyJobs, 4);

      const getRes = spawnSync(
        process.execPath,
        [cliEntry, "config", "get", "maxConcurrentAgyJobs"],
        { encoding: "utf8", env },
      );
      assert.equal(getRes.status, 0, getRes.stderr);
      assert.equal(getRes.stdout.trim(), "4");

      const hostRes = spawnSync(
        process.execPath,
        [cliEntry, "config", "set", "host", "0.0.0.0"],
        { encoding: "utf8", env },
      );
      assert.notEqual(hostRes.status, 0);
      assert.match(hostRes.stderr, /locked to 127\.0\.0\.1/);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
