import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSystemdUnit,
  normalizeCfTeam,
  parseCloudflaredProcessArgs,
  parseTunnelListOutput,
  validateCfAud,
} from "../src/setup-helpers.js";

describe("normalizeCfTeam", () => {
  it("keeps plain subdomain unchanged", () => {
    assert.deepEqual(normalizeCfTeam("myteam"), { team: "myteam", changed: false });
  });

  it("strips scheme, path, trailing slash, and .cloudflareaccess.com suffix", () => {
    assert.deepEqual(normalizeCfTeam("https://myteam.cloudflareaccess.com/"), {
      team: "myteam",
      changed: true,
    });
    assert.deepEqual(normalizeCfTeam("  MYTEAM.CLOUDFLAREACCESS.COM/cdn-cgi/access  "), {
      team: "MYTEAM",
      changed: true,
    });
    assert.deepEqual(normalizeCfTeam("myteam.cloudflareaccess.com"), {
      team: "myteam",
      changed: true,
    });
  });

  it("handles empty string", () => {
    assert.deepEqual(normalizeCfTeam("   "), { team: "", changed: false });
  });
});

describe("validateCfAud", () => {
  it("accepts a valid 64-char hex AUD tag or empty string", () => {
    const valid = "a".repeat(32) + "0123456789abcdef".repeat(2);
    assert.deepEqual(validateCfAud(valid), { valid: true });
    assert.deepEqual(validateCfAud(""), { valid: true });
  });

  it("warns specifically on a dashed UUID App UID", () => {
    const res = validateCfAud("123e4567-e89b-12d3-a456-426614174000");
    assert.equal(res.valid, false);
    assert.match(res.warning ?? "", /App UID/);
    assert.match(res.warning ?? "", /Additional settings/);
  });

  it("warns on unexpected non-hex or wrong-length strings", () => {
    const res = validateCfAud("not-a-valid-aud");
    assert.equal(res.valid, false);
    assert.match(res.warning ?? "", /64-character/);
  });
});

describe("parseCloudflaredProcessArgs", () => {
  it("detects dashboard-managed --token tunnel", () => {
    const ps = "/usr/bin/cloudflared tunnel --no-autoupdate run --token eyJhbc\n";
    assert.deepEqual(parseCloudflaredProcessArgs(ps), { mode: "token" });
  });

  it("detects local --config path (space or equals syntax)", () => {
    const ps1 = "/usr/bin/cloudflared tunnel --no-autoupdate --config /etc/cloudflared/config.yml run\n";
    assert.deepEqual(parseCloudflaredProcessArgs(ps1), {
      mode: "local",
      configPath: "/etc/cloudflared/config.yml",
    });

    const ps2 = "/usr/bin/cloudflared tunnel --config=/tmp/tunnel.json run\n";
    assert.deepEqual(parseCloudflaredProcessArgs(ps2), {
      mode: "local",
      configPath: "/tmp/tunnel.json",
    });
  });

  it("ignores grep lines and returns none when not running", () => {
    const ps = "bash -c grep -i cloudflared\n/usr/bin/node server.js\n";
    assert.deepEqual(parseCloudflaredProcessArgs(ps), { mode: "none" });
  });
});

describe("parseTunnelListOutput", () => {
  it("extracts tunnel names from tabular output", () => {
    const out = [
      "ID                                   NAME         CREATED              CONNECTIONS",
      "11111111-2222-3333-4444-555555555555 my-tunnel    2026-01-01T00:00:00Z 2xsjc01",
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee second-tun   2026-02-01T00:00:00Z",
    ].join("\n");
    assert.deepEqual(parseTunnelListOutput(out), ["my-tunnel", "second-tun"]);
  });
});

describe("buildSystemdUnit", () => {
  it("includes optional EnvironmentFile for non-secret user env vars", () => {
    const unit = buildSystemdUnit({
      nodeBin: "/usr/bin/node",
      scriptPath: "/opt/agyhub/dist/cli.js",
      servicePath: "/usr/local/bin:/usr/bin:/bin",
    });
    assert.match(unit, /^ExecStart=\/usr\/bin\/node \/opt\/agyhub\/dist\/cli\.js start$/m);
    assert.match(unit, /^Environment=PATH=\/usr\/local\/bin:\/usr\/bin:\/bin$/m);
    assert.match(unit, /^EnvironmentFile=-%h\/\.config\/agyhub\/env$/m);
  });
});
