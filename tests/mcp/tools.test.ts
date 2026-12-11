import { EventEmitter } from "events";
import fs from "fs";
import os from "os";
import path from "path";
import * as childProcess from "child_process";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"),
  spawn: jest.fn(),
}));

jest.mock("../../src/core/tts-service.factory", () => ({
  TTSService: jest.fn().mockImplementation(() => ({
    ensureReady: jest.fn().mockResolvedValue(undefined),
    synthesize: jest.fn(),
    getStatus: jest.fn().mockResolvedValue({
      ready: true,
      capabilities: ["voice-cloning", "paralinguistic-tags"],
      engineName: "chatterbox",
      version: "0.2.0",
    }),
    getEngineType: jest.fn().mockReturnValue("chatterbox"),
    getEngineName: jest.fn().mockReturnValue("chatterbox"),
    shutdown: jest.fn().mockResolvedValue(undefined),
    startBackgroundInitialization: jest.fn(),
  })),
}));

import {
  TTSTools,
  TTSToolSchemas,
  WINDOWS_POWERSHELL_PLAY_SCRIPT,
  estimatePlaybackTimeoutMs,
  executeToolAndHandleErrors,
} from "../../src/mcp/tools";
import {
  allocateUniqueAudioFile,
  clearOwnedAudioFilesForTest,
  ensureAudioRootDir,
  registerOwnedAudioFile,
} from "../../src/utils/audio-root";
import { SynthesisBusyError } from "../../src/utils/synthesis-queue";

const mockSpawn = childProcess.spawn as jest.Mock;

/**
 * Create a minimal valid RIFF/WAVE file with a chosen duration in seconds.
 */
function writeValidWav(filePath: string, durationSeconds = 1, sampleRate = 8000): void {
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const dataSize = Math.max(16, Math.round(byteRate * durationSeconds));
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  fs.writeFileSync(filePath, buf);
}

function makeFakeSpawnProcess(options?: {
  closeCode?: number | null;
  stdout?: string;
  stderr?: string;
  autoClose?: boolean;
}) {
  const proc = new EventEmitter() as any;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = jest.fn(() => {
    setImmediate(() => proc.emit("close", null));
    return true;
  });
  if (options?.autoClose !== false) {
    setImmediate(() => {
      if (options?.stdout) {
        proc.stdout.emit("data", Buffer.from(options.stdout));
      }
      if (options?.stderr) {
        proc.stderr.emit("data", Buffer.from(options.stderr));
      }
      proc.emit("close", options?.closeCode ?? 0);
    });
  }
  return proc;
}

describe("TTSTools (Real FS Containment, Dispatcher Validation & Playback)", () => {
  let ttsTools: TTSTools;
  let mockTTSService: any;
  let tempRoot: string;
  let tempConfigPath: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    jest.clearAllMocks();
    originalEnv = { ...process.env };
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lvmcp-tools-test-"));
    process.env.CHATTERBOX_OUTPUT_DIR = path.join(tempRoot, "audio-out");
    tempConfigPath = path.join(tempRoot, "config.json");
    process.env.LOCAL_VOICE_MCP_CONFIG = tempConfigPath;
    clearOwnedAudioFilesForTest();

    ttsTools = new TTSTools();
    mockTTSService = (ttsTools as any).ttsService;

    // Default spawn behavior: osascript returns false (not muted), ffplay probe succeeds, player exits 0
    mockSpawn.mockImplementation((cmd: string) => {
      if (cmd === "osascript") {
        return makeFakeSpawnProcess({ closeCode: 0, stdout: "false\n" });
      }
      return makeFakeSpawnProcess({ closeCode: 0 });
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env = originalEnv;
    clearOwnedAudioFilesForTest();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  describe("synthesizeText", () => {
    it("synthesizes text successfully and registers file ownership", async () => {
      const audioFile = allocateUniqueAudioFile("tts", "chatterbox");
      writeValidWav(audioFile, 1);
      mockTTSService.synthesize.mockResolvedValue(audioFile);

      const result = await ttsTools.synthesizeText({ text: "Hello world" });

      expect(result.content).toHaveLength(1);
      const body = JSON.parse(result.content[0].text!);
      expect(body.success).toBe(true);
      expect(body.audioFile).toBe(audioFile);
      expect(body.textLength).toBe(11);
    });

    it("returns Service Busy when synthesis concurrency queue is full", async () => {
      mockTTSService.synthesize.mockRejectedValue(new SynthesisBusyError());

      const result = await ttsTools.synthesizeText({ text: "Busy test" });
      expect(result.isError).toBe(true);
      const body = JSON.parse(result.content[0].text!);
      expect(body.error).toBe("Service Busy");
      expect(body.code).toBe("SYNTHESIS_BUSY");
    });

    it("rejects per-request model_path and voices_path", async () => {
      const result = await ttsTools.synthesizeText({
        text: "Hello",
        model_path: "/tmp/custom.onnx",
      });
      expect(result.isError).toBe(true);
      expect(mockTTSService.synthesize).not.toHaveBeenCalled();
    });

    it("rejects paths outside the configured audio root", async () => {
      const outside = path.join(tempRoot, "escape.wav");
      writeValidWav(outside, 1);
      mockTTSService.synthesize.mockResolvedValue(outside);

      const result = await ttsTools.synthesizeText({ text: "Hello" });
      expect(result.isError).toBe(true);
      const body = JSON.parse(result.content[0].text!);
      expect(body.success).toBe(false);
    });
  });

  describe("Dispatcher Validation & Protocol Errors", () => {
    it("rejects malformed deleteAfterPlay='false' BEFORE any playback or deletion", async () => {
      const audioFile = allocateUniqueAudioFile("tts", "chatterbox");
      writeValidWav(audioFile, 1);

      const result = await executeToolAndHandleErrors(
        "play_audio",
        { audioFile, deleteAfterPlay: "false" },
        ttsTools
      );

      expect(result.isError).toBe(true);
      const body = JSON.parse(result.content[0].text!);
      expect(body.error).toBe("Invalid Arguments");
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(fs.existsSync(audioFile)).toBe(true);
    });

    it("throws SDK McpError(InvalidParams) for unknown tool names", async () => {
      await expect(
        executeToolAndHandleErrors("nonexistent_tool", {}, ttsTools)
      ).rejects.toThrow(McpError);

      try {
        await executeToolAndHandleErrors("nonexistent_tool", {}, ttsTools);
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        expect((err as McpError).code).toBe(ErrorCode.InvalidParams);
      }
    });
  });

  describe("playAudio Security, Ownership & Quiet Mode", () => {
    it("rejects final-component symlinks and symlinked parent directories escaping the audio root", async () => {
      const outsideSecret = path.join(tempRoot, "outside.wav");
      writeValidWav(outsideSecret, 1);
      const audioRoot = ensureAudioRootDir("chatterbox");

      // Final-component symlink
      const fileLink = path.join(audioRoot, "link.wav");
      fs.symlinkSync(outsideSecret, fileLink);

      const res1 = await ttsTools.playAudio({
        audioFile: fileLink,
        deleteAfterPlay: true,
      });
      expect(res1.isError).toBe(true);
      expect(fs.existsSync(outsideSecret)).toBe(true);

      // Symlinked parent directory
      const outsideDir = path.join(tempRoot, "outside-dir");
      fs.mkdirSync(outsideDir);
      const outsideTarget = path.join(outsideDir, "victim.wav");
      writeValidWav(outsideTarget, 1);
      const dirLink = path.join(audioRoot, "linked-dir");
      fs.symlinkSync(outsideDir, dirLink);

      const res2 = await ttsTools.playAudio({
        audioFile: path.join(dirLink, "victim.wav"),
        deleteAfterPlay: true,
      });
      expect(res2.isError).toBe(true);
      expect(fs.existsSync(outsideTarget)).toBe(true);
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it("deletes owned files by default, but refuses to auto-delete files NOT owned by this service", async () => {
      // Owned file
      const ownedFile = allocateUniqueAudioFile("tts", "chatterbox");
      writeValidWav(ownedFile, 1);
      const resOwned = await ttsTools.playAudio({ audioFile: ownedFile });
      expect(resOwned.isError).toBeUndefined();
      const bodyOwned = JSON.parse(resOwned.content[0].text!);
      expect(bodyOwned.fileDeleted).toBe(true);
      expect(fs.existsSync(ownedFile)).toBe(false);

      // Unowned file sitting inside the audio root
      const audioRoot = ensureAudioRootDir("chatterbox");
      const unownedFile = path.join(audioRoot, "manual-recording.wav");
      writeValidWav(unownedFile, 1);
      const resUnowned = await ttsTools.playAudio({
        audioFile: unownedFile,
        deleteAfterPlay: true,
      });
      expect(resUnowned.isError).toBeUndefined();
      const bodyUnowned = JSON.parse(resUnowned.content[0].text!);
      expect(bodyUnowned.fileDeleted).toBe(false);
      expect(bodyUnowned.deleteMessage).toContain("not owned");
      expect(fs.existsSync(unownedFile)).toBe(true);
    });

    it("skips playback cleanly when Quiet Mode is enabled and deletes owned file", async () => {
      const ownedFile = allocateUniqueAudioFile("tts", "chatterbox");
      writeValidWav(ownedFile, 1);
      fs.writeFileSync(tempConfigPath, JSON.stringify({ quietMode: true }), "utf-8");

      const result = await ttsTools.playAudio({
        audioFile: ownedFile,
        deleteAfterPlay: true,
      });
      const body = JSON.parse(result.content[0].text!);
      expect(body.success).toBe(true);
      expect(body.skipped).toBe(true);
      expect(body.quietMode).toBe(true);
      expect(body.fileDeleted).toBe(true);
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(fs.existsSync(ownedFile)).toBe(false);
    });

    it("treats effective volume 0 as silent success without spawning any audio player", async () => {
      const ownedFile = allocateUniqueAudioFile("tts", "chatterbox");
      writeValidWav(ownedFile, 1);

      const result = await ttsTools.playAudio({
        audioFile: ownedFile,
        volume: 0,
        deleteAfterPlay: true,
      });
      const body = JSON.parse(result.content[0].text!);
      expect(body.success).toBe(true);
      expect(body.silent).toBe(true);
      expect(body.volume).toBe(0);
      expect(body.fileDeleted).toBe(true);
      // Only osascript (on darwin) may have been called; NO audio player spawned
      const playerCalls = mockSpawn.mock.calls.filter(
        ([cmd]: [string]) => cmd !== "osascript"
      );
      expect(playerCalls).toHaveLength(0);
      expect(fs.existsSync(ownedFile)).toBe(false);
    });

    it("passes Windows filename via env var using a constant PowerShell script (safe for typographic quotes)", async () => {
      const origPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });
      try {
        const audioRoot = ensureAudioRootDir("chatterbox");
        const trickyFile = path.join(audioRoot, "speaker’s clip.wav");
        writeValidWav(trickyFile, 1);
        registerOwnedAudioFile(trickyFile);

        // Make ffplay probe fail so Windows PowerShell fallback is chosen
        mockSpawn.mockImplementation((cmd: string) => {
          if (cmd === "ffplay") {
            return makeFakeSpawnProcess({ closeCode: 1 });
          }
          return makeFakeSpawnProcess({ closeCode: 0 });
        });

        const result = await ttsTools.playAudio({
          audioFile: trickyFile,
          volume: 60,
          deleteAfterPlay: false,
        });
        expect(result.isError).toBeUndefined();

        const psCall = mockSpawn.mock.calls.find(
          ([cmd]: [string]) => cmd === "powershell"
        );
        expect(psCall).toBeDefined();
        const [, psArgs, psOpts] = psCall!;
        expect(psArgs).toContain(WINDOWS_POWERSHELL_PLAY_SCRIPT);
        // Script must never interpolate the filename
        expect(psArgs.join(" ")).not.toContain("speaker’s");
        expect(psOpts.env.LOCAL_VOICE_PLAY_FILE).toBe(fs.realpathSync(trickyFile));
        expect(psOpts.env.LOCAL_VOICE_PLAY_VOLUME).toBe("0.6");
      } finally {
        Object.defineProperty(process, "platform", { value: origPlatform });
      }
    });

    it("does NOT cut off a healthy clip longer than 30 seconds (fake timers)", async () => {
      const audioFile = allocateUniqueAudioFile("tts", "chatterbox");
      // 45-second WAV file -> duration-aware timeout should be >= 75s
      writeValidWav(audioFile, 45);
      expect(estimatePlaybackTimeoutMs(audioFile)).toBeGreaterThanOrEqual(75_000);

      let playerProc: any;
      mockSpawn.mockImplementation((cmd: string, args: string[]) => {
        if (cmd === "osascript") {
          const p = new EventEmitter() as any;
          p.stdout = new EventEmitter();
          p.stderr = new EventEmitter();
          p.kill = jest.fn();
          Promise.resolve().then(() => {
            p.stdout.emit("data", Buffer.from("false\n"));
            p.emit("close", 0);
          });
          return p;
        }
        if (cmd === "ffplay" && args[0] === "-version") {
          const p = new EventEmitter() as any;
          Promise.resolve().then(() => p.emit("close", 0));
          return p;
        }
        playerProc = new EventEmitter() as any;
        playerProc.stderr = new EventEmitter();
        playerProc.kill = jest.fn();
        return playerProc;
      });

      jest.useFakeTimers();
      const playPromise = ttsTools.playAudio({
        audioFile,
        deleteAfterPlay: true,
      });

      // Flush microtasks for mute check + ffplay probe
      for (let i = 0; i < 10; i++) {
        await Promise.resolve();
      }
      expect(playerProc).toBeDefined();

      // Advance past the old 30s cutoff to 45s — player must NOT be killed!
      jest.advanceTimersByTime(45_000);
      expect(playerProc.kill).not.toHaveBeenCalled();

      // Now simulate healthy clip finishing at 45s
      playerProc.emit("close", 0);
      const result = await playPromise;
      expect(result.isError).toBeUndefined();
      const body = JSON.parse(result.content[0].text!);
      expect(body.success).toBe(true);
      expect(body.fileDeleted).toBe(true);
      expect(fs.existsSync(audioFile)).toBe(false);
    });
  });

  describe("getStatus", () => {
    it("returns operational status when ready", async () => {
      const result = await ttsTools.getStatus();
      expect(result.isError).toBeUndefined();
      const body = JSON.parse(result.content[0].text!);
      expect(body.success).toBe(true);
      expect(body.status).toBe("operational");
    });

    it("returns error status when ensureReady fails", async () => {
      mockTTSService.ensureReady.mockRejectedValue(new Error("Service not ready"));
      const result = await ttsTools.getStatus();
      expect(result.isError).toBe(true);
      const body = JSON.parse(result.content[0].text!);
      expect(body.success).toBe(false);
      expect(body.status).toBe("error");
      expect(body.error).toContain("Service not ready");
    });
  });
});

describe("TTSToolSchemas", () => {
  it("validates synthesizeText and playAudio schemas", () => {
    expect(() => TTSToolSchemas.synthesizeText.text.parse("Hello")).not.toThrow();
    expect(() => TTSToolSchemas.synthesizeText.text.parse("")).toThrow();
    expect(() => TTSToolSchemas.playAudio.audioFile.parse("/tmp/a.wav")).not.toThrow();
    expect(() => TTSToolSchemas.playAudio.audioFile.parse("")).toThrow();
    expect(() => TTSToolSchemas.playAudio.volume?.parse(50)).not.toThrow();
    expect(() => TTSToolSchemas.playAudio.volume?.parse(101)).toThrow();
    expect(() => TTSToolSchemas.playAudio.deleteAfterPlay?.parse(true)).not.toThrow();
    expect(() => TTSToolSchemas.playAudio.deleteAfterPlay?.parse("false" as any)).toThrow();
  });
});
