import fs from "fs";
import os from "os";
import path from "path";
import {
  argvMatchesTray,
  extractExecutedPythonScript,
  parseTrayCliArgs,
  saveUserConfig,
} from "../../src/tray-cli";

describe("tray-cli argument validation, identity checks, and config permissions", () => {
  let tempRoot: string;
  let originalConfigEnv: string | undefined;

  beforeEach(() => {
    originalConfigEnv = process.env.LOCAL_VOICE_MCP_CONFIG;
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lvmcp-traycli-test-"));
    process.env.LOCAL_VOICE_MCP_CONFIG = path.join(tempRoot, "config.json");
  });

  afterEach(() => {
    if (originalConfigEnv !== undefined) {
      process.env.LOCAL_VOICE_MCP_CONFIG = originalConfigEnv;
    } else {
      delete process.env.LOCAL_VOICE_MCP_CONFIG;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  describe("parseTrayCliArgs", () => {
    it("accepts valid commands including --version and --background --force", () => {
      expect(parseTrayCliArgs([])).toEqual({
        action: "launch",
        background: false,
        force: false,
      });
      expect(parseTrayCliArgs(["--version"])).toEqual({ action: "version" });
      expect(parseTrayCliArgs(["-v"])).toEqual({ action: "version" });
      expect(parseTrayCliArgs(["--status"])).toEqual({ action: "status" });
      expect(parseTrayCliArgs(["--stop"])).toEqual({ action: "stop" });
      expect(parseTrayCliArgs(["--quiet", "on"])).toEqual({
        action: "quiet",
        enabled: true,
      });
      expect(parseTrayCliArgs(["--volume", "75"])).toEqual({
        action: "volume",
        value: 75,
      });
      expect(parseTrayCliArgs(["--volume", "default"])).toEqual({
        action: "volume",
        value: null,
      });
      expect(parseTrayCliArgs(["-d", "--force"])).toEqual({
        action: "launch",
        background: true,
        force: true,
      });
    });

    it("rejects unknown flags and unexpected positional arguments instead of launching GUI", () => {
      expect(() => parseTrayCliArgs(["--unknown-flag"])).toThrow(/Unknown option/);
      expect(() => parseTrayCliArgs(["extra-arg"])).toThrow(/Unknown option/);
      expect(() => parseTrayCliArgs(["--status", "--stop"])).toThrow(/Conflicting/);
      expect(() => parseTrayCliArgs(["--quiet", "maybe"])).toThrow(/requires 'on' or 'off'/);
      expect(() => parseTrayCliArgs(["--volume", "150"])).toThrow(/0-100/);
    });
  });

  describe("argvMatchesTray script-position verification", () => {
    it("matches only when tray_app.py is the executed script, not an argument to another tool", () => {
      const script = "/opt/local-voice/scripts/tray_app.py";
      expect(
        argvMatchesTray(["/usr/bin/python3", script, "--ready-file", "/tmp/r"], script)
      ).toBe(true);
      expect(
        argvMatchesTray(["/usr/bin/python3", "-B", "-u", script], script)
      ).toBe(true);
      expect(
        extractExecutedPythonScript(["/usr/bin/python3", "/usr/bin/black", script])
      ).toBe("/usr/bin/black");
      expect(
        argvMatchesTray(["/usr/bin/python3", "/usr/bin/black", script], script)
      ).toBe(false);
      expect(
        argvMatchesTray(["/usr/bin/python3", "-m", "ruff", "check", script], script)
      ).toBe(false);
    });
  });

  describe("saveUserConfig permissions", () => {
    it("writes config atomically with 0600 permissions on POSIX", () => {
      saveUserConfig({ quietMode: true, volume: 40 });
      const cfgPath = process.env.LOCAL_VOICE_MCP_CONFIG!;
      expect(fs.existsSync(cfgPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(cfgPath, "utf-8"))).toEqual({
        quietMode: true,
        volume: 40,
      });
      if (process.platform !== "win32") {
        const mode = fs.statSync(cfgPath).mode & 0o777;
        expect(mode).toBe(0o600);
      }
    });
  });
});
