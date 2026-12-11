// Jest setup file
import fs from "fs";
import path from "path";
import os from "os";

// Create an isolated per-suite temp directory so parallel workers or pre-existing
// directories are never clobbered or deleted by teardown.
const TEST_TEMP_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "local-voice-mcp-test-")
);

// Isolate unit tests from the host machine's ~/.local-voice-mcp/config.json
process.env.LOCAL_VOICE_MCP_CONFIG = path.join(
  TEST_TEMP_DIR,
  "nonexistent-config.json"
);

afterAll(() => {
  // Clean up only the directory created for this suite invocation
  if (fs.existsSync(TEST_TEMP_DIR)) {
    fs.rmSync(TEST_TEMP_DIR, { recursive: true, force: true });
  }
});

// Mock console methods to reduce noise in tests
global.console = {
  ...console,
  log: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
};
