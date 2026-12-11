import { EventEmitter } from "events";
import fs from "fs";
import os from "os";
import path from "path";
import * as childProcess from "child_process";

jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"),
  spawn: jest.fn(),
  spawnSync: jest.fn().mockReturnValue({ status: 0, stdout: "/usr/bin/python3\n" }),
}));

import { ChatterboxEngine } from "../../src/core/chatterbox.engine";
import { ChatterboxService } from "../../src/core/chatterbox.service";
import { clearOwnedAudioFilesForTest } from "../../src/utils/audio-root";

const mockSpawn = childProcess.spawn as jest.Mock;

function createMockChild(options?: {
  exitCode?: number | null;
  stderr?: string;
  stdout?: string;
  spawnError?: Error;
  writeOutputTo?: string;
  delayMs?: number;
  autoClose?: boolean;
}) {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  let capturedStdin = "";
  child.stdin = new EventEmitter();
  child.stdin.end = jest.fn((chunk?: string) => {
    if (chunk) {
      capturedStdin += chunk;
    }
  });
  child.getCapturedStdin = () => capturedStdin;
  child.kill = jest.fn((sig?: string) => {
    child.signalCode = sig || "SIGTERM";
    setImmediate(() => child.emit("close", null, child.signalCode));
    return true;
  });

  if (options?.spawnError) {
    setImmediate(() => child.emit("error", options.spawnError));
  } else if (options?.autoClose !== false) {
    const emitClose = () => {
      if (options?.stdout) {
        child.stdout.emit("data", Buffer.from(options.stdout));
      }
      if (options?.stderr) {
        child.stderr.emit("data", Buffer.from(options.stderr));
      }
      if (options?.writeOutputTo) {
        fs.writeFileSync(options.writeOutputTo, Buffer.from("RIFF....WAVEfmt data"));
      }
      child.exitCode = options?.exitCode ?? 0;
      child.emit("close", child.exitCode, null);
    };
    if (options?.delayMs) {
      setTimeout(emitClose, options.delayMs);
    } else {
      setImmediate(emitClose);
    }
  }

  return child;
}

describe("ChatterboxEngine (Production Implementation) & ChatterboxService Delegation", () => {
  let tempRoot: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    jest.clearAllMocks();
    originalEnv = { ...process.env };
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lvmcp-cb-test-"));
    process.env.CHATTERBOX_OUTPUT_DIR = path.join(tempRoot, "out");
    process.env.PYTHON_PATH = "/usr/bin/python3";
    clearOwnedAudioFilesForTest();
  });

  afterEach(() => {
    process.env = originalEnv;
    clearOwnedAudioFilesForTest();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  describe("ensureReady real environment probe", () => {
    it("marks engine ready ONLY when --check-env succeeds", async () => {
      mockSpawn.mockImplementationOnce(() =>
        createMockChild({ exitCode: 0, stdout: "OK:mlx\n" })
      );

      const engine = new ChatterboxEngine();
      await expect(engine.ensureReady()).resolves.toBeUndefined();

      const status = await engine.getStatus();
      expect(status.ready).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        expect.any(String),
        [expect.stringContaining("tts_runner.py"), "--check-env"],
        expect.any(Object)
      );
    });

    it("reports ready=false and throws when configured PYTHON_PATH cannot execute", async () => {
      mockSpawn.mockImplementationOnce(() =>
        createMockChild({ spawnError: new Error("spawn /missing/python ENOENT") })
      );

      const engine = new ChatterboxEngine();
      await expect(engine.ensureReady()).rejects.toThrow(/ENOENT|could not be executed/);

      const status = await engine.getStatus();
      expect(status.ready).toBe(false);
      expect(status.error).toMatch(/ENOENT/);
    });

    it("reports missing backend prerequisite when --check-env exits non-zero", async () => {
      mockSpawn.mockImplementationOnce(() =>
        createMockChild({
          exitCode: 1,
          stderr: "Environment check failed: PyTorch is required but not installed",
        })
      );

      const engine = new ChatterboxEngine();
      await expect(engine.ensureReady()).rejects.toThrow(/PyTorch is required/);

      const status = await engine.getStatus();
      expect(status.ready).toBe(false);
    });
  });

  describe("Unicode text over stdin & concurrent uniqueness", () => {
    it("accepts smart quotes, accents, slashes, double dashes, leading hyphens, and multiline prose via stdin", async () => {
      const utterance =
        "--flag-like start\nI’m ready at the café for input/output — great!";
      let spawnedArgs: string[] = [];
      let capturedChild: any;

      mockSpawn.mockImplementationOnce((_cmd: string, args: string[]) => {
        spawnedArgs = args;
        const outputIdx = args.indexOf("--output");
        const outPath = args[outputIdx + 1];
        capturedChild = createMockChild({ exitCode: 0, writeOutputTo: outPath });
        return capturedChild;
      });

      const engine = new ChatterboxEngine();
      const outputFile = await engine.synthesize(utterance, {});

      expect(fs.existsSync(outputFile)).toBe(true);
      expect(spawnedArgs).toContain("--text-stdin");
      expect(spawnedArgs).not.toContain("--text");
      expect(spawnedArgs.join(" ")).not.toContain("café");
      expect(capturedChild.getCapturedStdin()).toBe(utterance);
    });

    it("generates distinct exclusive output files for concurrent calls within the same millisecond", async () => {
      const fixedNow = 1700000000000;
      const dateSpy = jest.spyOn(Date, "now").mockReturnValue(fixedNow);

      mockSpawn.mockImplementation((_cmd: string, args: string[]) => {
        const outputIdx = args.indexOf("--output");
        const outPath = args[outputIdx + 1];
        return createMockChild({ exitCode: 0, writeOutputTo: outPath });
      });

      try {
        const engine = new ChatterboxEngine();
        const [fileA, fileB] = await Promise.all([
          engine.synthesize("First sentence", {}),
          engine.synthesize("Second sentence", {}),
        ]);

        expect(fileA).not.toBe(fileB);
        expect(fs.existsSync(fileA)).toBe(true);
        expect(fs.existsSync(fileB)).toBe(true);
      } finally {
        dateSpy.mockRestore();
      }
    });

    it("delegates ChatterboxService calls directly to ChatterboxEngine", async () => {
      let capturedChild: any;
      mockSpawn.mockImplementationOnce((_cmd: string, args: string[]) => {
        const outPath = args[args.indexOf("--output") + 1];
        capturedChild = createMockChild({ exitCode: 0, writeOutputTo: outPath });
        return capturedChild;
      });

      const service = new ChatterboxService();
      const outPath = await service.synthesize("Delegated café test", {});
      expect(fs.existsSync(outPath)).toBe(true);
      expect(capturedChild.getCapturedStdin()).toBe("Delegated café test");
    });
  });

  describe("referenceAudio security (SMB/UNC & root containment)", () => {
    it("rejects Windows UNC paths and unsupported extensions BEFORE any filesystem call", () => {
      const existsSpy = jest.spyOn(fs, "existsSync");
      const statSpy = jest.spyOn(fs, "statSync");
      const engine = new ChatterboxEngine();

      const cases: Array<[string, RegExp]> = [
        ["\\\\evil-host\\share\\voice.wav", /UNC|network/i],
        ["//evil-host/share/voice.wav", /UNC|network/i],
        [path.join(tempRoot, "notes.txt"), /Unsupported reference audio format/],
      ];

      for (const [candidate, expectedErr] of cases) {
        let caught: unknown;
        try {
          engine.validateReferenceAudioPath(candidate);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toMatch(expectedErr);
      }

      expect(existsSpy).not.toHaveBeenCalled();
      expect(statSpy).not.toHaveBeenCalled();
      existsSpy.mockRestore();
      statSpy.mockRestore();
    });

    it("restricts caller-supplied referenceAudio to TTS_REFERENCE_AUDIO_DIR when configured", () => {
      const allowedDir = path.join(tempRoot, "refs");
      const outsideDir = path.join(tempRoot, "other");
      fs.mkdirSync(allowedDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      const goodFile = path.join(allowedDir, "voice.wav");
      const badFile = path.join(outsideDir, "voice.wav");
      fs.writeFileSync(goodFile, "RIFF");
      fs.writeFileSync(badFile, "RIFF");

      process.env.TTS_REFERENCE_AUDIO_DIR = allowedDir;
      const engine = new ChatterboxEngine();

      expect(engine.validateReferenceAudioPath(goodFile)).toBe(
        fs.realpathSync(goodFile)
      );
      expect(() => engine.validateReferenceAudioPath(badFile)).toThrow(
        /outside approved local directories/
      );
    });
  });

  describe("cancellation and shutdown lifecycle", () => {
    it("terminates active worker on AbortSignal and removes partial output after close", async () => {
      let outPath = "";
      let spawnedChild: any;
      mockSpawn.mockImplementationOnce((_cmd: string, args: string[]) => {
        outPath = args[args.indexOf("--output") + 1];
        spawnedChild = createMockChild({ autoClose: false });
        return spawnedChild;
      });

      const engine = new ChatterboxEngine();
      const ac = new AbortController();
      const promise = engine.synthesize("Long utterance", {}, { signal: ac.signal });

      // Wait a tick for spawn
      await new Promise((r) => setImmediate(r));
      expect(fs.existsSync(outPath)).toBe(true);

      ac.abort();
      await expect(promise).rejects.toThrow(/cancelled/i);
      expect(spawnedChild.kill).toHaveBeenCalledWith("SIGTERM");
      expect(fs.existsSync(outPath)).toBe(false);
    });
  });
});
