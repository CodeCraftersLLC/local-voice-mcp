import { EventEmitter } from "events";
import fs from "fs";
import http from "http";
import https from "https";
import os from "os";
import path from "path";
import * as childProcess from "child_process";

jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"),
  spawn: jest.fn(),
  spawnSync: jest.fn().mockReturnValue({ status: 0, stdout: "/usr/bin/python3\n" }),
}));

import { TTSService } from "../../src/core/tts-service.factory";
import { KokoroEngine } from "../../src/core/kokoro.engine";
import { ITTSEngine } from "../../src/core/tts-engine.interface";
import { SynthesisBusyError } from "../../src/utils/synthesis-queue";

const mockSpawn = childProcess.spawn as jest.Mock;

describe("TTSService & KokoroEngine Hardening", () => {
  let originalEnv: NodeJS.ProcessEnv;
  let tempRoot: string;

  beforeEach(() => {
    jest.clearAllMocks();
    originalEnv = { ...process.env };
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lvmcp-factory-test-"));
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  describe("Engine Selection", () => {
    it("should default to chatterbox engine when TTS_ENGINE is not set", () => {
      delete process.env.TTS_ENGINE;
      const service = new TTSService();
      expect(service.getEngineType()).toBe("chatterbox");
      expect(service.getEngineName()).toBe("chatterbox");
    });

    it("should use chatterbox engine when TTS_ENGINE is set to chatterbox", () => {
      process.env.TTS_ENGINE = "chatterbox";
      const service = new TTSService();
      expect(service.getEngineType()).toBe("chatterbox");
      expect(service.getEngineName()).toBe("chatterbox");
    });

    it("should use kokoro engine when TTS_ENGINE is set to kokoro", () => {
      process.env.TTS_ENGINE = "kokoro";
      const service = new TTSService();
      expect(service.getEngineType()).toBe("kokoro");
      expect(service.getEngineName()).toBe("kokoro");
    });

    it("should default to chatterbox for unknown engine types", () => {
      process.env.TTS_ENGINE = "unknown-engine";
      const service = new TTSService();
      expect(service.getEngineType()).toBe("chatterbox");
      expect(service.getEngineName()).toBe("chatterbox");
    });

    it("should handle case-insensitive engine names", () => {
      process.env.TTS_ENGINE = "KOKORO";
      const service = new TTSService();
      expect(service.getEngineType()).toBe("kokoro");
    });
  });

  describe("Bounded Concurrency Queue", () => {
    it("bounds active + queued jobs and rejects excess requests with SynthesisBusyError", async () => {
      const resolvers: Array<(val: string) => void> = [];
      const fakeEngine: ITTSEngine = {
        engineName: "chatterbox",
        ensureReady: jest.fn().mockResolvedValue(undefined),
        validateOptions: jest.fn(),
        getStatus: jest.fn().mockResolvedValue({
          ready: true,
          capabilities: [],
          engineName: "chatterbox",
        }),
        shutdown: jest.fn().mockResolvedValue(undefined),
        synthesize: jest.fn().mockImplementation(
          () =>
            new Promise<string>((resolve) => {
              resolvers.push(resolve);
            })
        ),
      };

      const service = new TTSService({
        engine: fakeEngine,
        maxConcurrent: 1,
        maxQueued: 1,
      });

      const first = service.synthesize("one", {});
      const second = service.synthesize("two", {});
      const third = service.synthesize("three", {});

      await expect(third).rejects.toBeInstanceOf(SynthesisBusyError);
      await new Promise((r) => setImmediate(r));
      expect(fakeEngine.synthesize).toHaveBeenCalledTimes(1);

      resolvers[0]("/tmp/one.wav");
      await expect(first).resolves.toBe("/tmp/one.wav");

      // Wait a tick for queued job to start
      await new Promise((r) => setImmediate(r));
      expect(fakeEngine.synthesize).toHaveBeenCalledTimes(2);
      resolvers[1]("/tmp/two.wav");
      await expect(second).resolves.toBe("/tmp/two.wav");
    });
  });

  describe("KokoroEngine path preservation, atomic download, and option security", () => {
    it("rejects per-request model_path and voices_path", () => {
      const engine = new KokoroEngine();
      expect(() =>
        engine.validateOptions({ model_path: "\\\\evil\\share\\m.onnx" })
      ).toThrow(/Per-request model_path/);
      expect(() =>
        engine.validateOptions({ voices_path: "/tmp/voices.bin" })
      ).toThrow(/Per-request model_path/);
      expect(() => engine.validateOptions(null as any)).toThrow(
        /Options must be an object/
      );
      expect(() => engine.validateOptions({ speed: 3.0 })).toThrow(
        /Speed must be between/
      );
    });

    it("preserves operator-supplied KOKORO_MODEL_PATH and KOKORO_VOICES_PATH without downloading", async () => {
      const customModel = path.join(tempRoot, "custom-model.onnx");
      const customVoices = path.join(tempRoot, "custom-voices.bin");
      fs.writeFileSync(customModel, Buffer.alloc(2048, 1));
      fs.writeFileSync(customVoices, Buffer.alloc(2048, 2));

      process.env.KOKORO_MODEL_PATH = customModel;
      process.env.KOKORO_VOICES_PATH = customVoices;

      const httpsGetSpy = jest.spyOn(https, "get");
      // Mock dependency check (exit 0 without Unicode sentinel)
      mockSpawn.mockImplementationOnce(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setImmediate(() => proc.emit("close", 0));
        return proc;
      });

      const engine = new KokoroEngine();
      await engine.ensureReady();

      expect(httpsGetSpy).not.toHaveBeenCalled();
      expect(process.env.KOKORO_MODEL_PATH).toBe(customModel);
      expect(process.env.KOKORO_VOICES_PATH).toBe(customVoices);
      // Verify probe did NOT include Unicode emoji sentinel
      expect(mockSpawn).toHaveBeenCalledWith(
        expect.any(String),
        ["-c", "import kokoro_onnx, soundfile, numpy"]
      );
    });

    it("does not leave an empty or partial destination file when download returns HTTP 500", async () => {
      const destFile = path.join(tempRoot, "kokoro-v1.0.onnx");
      jest.spyOn(https, "get").mockImplementation(((_url: any, cb: any) => {
        const fakeRes = new EventEmitter() as any;
        fakeRes.statusCode = 500;
        fakeRes.headers = {};
        fakeRes.resume = jest.fn();
        setImmediate(() => cb(fakeRes));
        return new EventEmitter() as unknown as http.ClientRequest;
      }) as any);

      const engine = new KokoroEngine();
      await expect(
        engine.downloadFile("https://example.invalid/model.onnx", destFile)
      ).rejects.toThrow(/HTTP 500/);

      expect(fs.existsSync(destFile)).toBe(false);
      // Ensure no leftover .tmp files exist either
      expect(fs.readdirSync(tempRoot)).toEqual([]);
    });
  });
});
