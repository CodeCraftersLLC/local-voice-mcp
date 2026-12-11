import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import request from "supertest";
import { createHttpApp, startApp } from "../src/server";
import { TTSService } from "../src/core/tts-service.factory";
import {
  allocateUniqueAudioFile,
  clearOwnedAudioFilesForTest,
  ensureAudioRootDir,
} from "../src/utils/audio-root";
import { SynthesisBusyError } from "../src/utils/synthesis-queue";

function makeStubService(overrides: Partial<TTSService> = {}): TTSService {
  return {
    ensureReady: jest.fn().mockResolvedValue(undefined),
    synthesize: jest.fn(),
    getStatus: jest.fn().mockResolvedValue({
      ready: true,
      capabilities: ["voice-cloning"],
      engineName: "chatterbox",
      version: "0.2.0",
    }),
    shutdown: jest.fn().mockResolvedValue(undefined),
    getEngineType: jest.fn().mockReturnValue("chatterbox"),
    getEngineName: jest.fn().mockReturnValue("chatterbox"),
    ...overrides,
  } as unknown as TTSService;
}

describe("HTTP Server (Real Express App & Lifecycle)", () => {
  let tempRoot: string;
  let originalApiKey: string | undefined;
  let originalOutputDir: string | undefined;

  beforeEach(() => {
    originalApiKey = process.env.API_KEY;
    originalOutputDir = process.env.CHATTERBOX_OUTPUT_DIR;
    process.env.API_KEY = "test-secret-api-key";
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lvmcp-http-test-"));
    process.env.CHATTERBOX_OUTPUT_DIR = path.join(tempRoot, "audio-out");
    clearOwnedAudioFilesForTest();
  });

  afterEach(() => {
    if (originalApiKey !== undefined) {
      process.env.API_KEY = originalApiKey;
    } else {
      delete process.env.API_KEY;
    }
    if (originalOutputDir !== undefined) {
      process.env.CHATTERBOX_OUTPUT_DIR = originalOutputDir;
    } else {
      delete process.env.CHATTERBOX_OUTPUT_DIR;
    }
    clearOwnedAudioFilesForTest();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  describe("startApp", () => {
    it("fails fast when API_KEY is not configured", async () => {
      delete process.env.API_KEY;
      const stub = makeStubService();
      await expect(startApp(0, "127.0.0.1", stub)).rejects.toThrow(/API_KEY/);
    });

    it("binds to loopback (127.0.0.1) by default", async () => {
      const stub = makeStubService();
      const server = await startApp(0, undefined, stub);
      try {
        const addr = server.address();
        expect(addr).not.toBeNull();
        expect(typeof addr).toBe("object");
        if (addr && typeof addr === "object") {
          expect(addr.address).toBe("127.0.0.1");
          expect(addr.port).toBeGreaterThan(0);
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("rejects with EADDRINUSE when the target port is already occupied", async () => {
      const blocker = net.createServer();
      await new Promise<void>((resolve) =>
        blocker.listen(0, "127.0.0.1", () => resolve())
      );
      const occupiedPort = (blocker.address() as net.AddressInfo).port;
      const stub = makeStubService();

      try {
        await expect(
          startApp(occupiedPort, "127.0.0.1", stub)
        ).rejects.toThrow(/EADDRINUSE|already in use/i);
      } finally {
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
      }
    });
  });

  describe("POST /tts security, validation, and streaming", () => {
    it("rejects unauthenticated requests BEFORE JSON parsing (including compressed bodies)", async () => {
      const stub = makeStubService();
      const app = createHttpApp(stub);

      const res = await request(app)
        .post("/tts")
        .set("Content-Type", "application/json")
        .set("Content-Encoding", "gzip")
        .send("not-even-valid-gzip");

      expect(res.status).toBe(401);
      expect(stub.synthesize).not.toHaveBeenCalled();
    });

    it("rejects non-JSON Content-Type with 415 and compressed JSON with 415", async () => {
      const stub = makeStubService();
      const app = createHttpApp(stub);

      const wrongType = await request(app)
        .post("/tts")
        .set("x-api-key", "test-secret-api-key")
        .set("Content-Type", "text/plain")
        .send("hello");
      expect(wrongType.status).toBe(415);

      const compressed = await request(app)
        .post("/tts")
        .set("x-api-key", "test-secret-api-key")
        .set("Content-Type", "application/json")
        .set("Content-Encoding", "gzip")
        .send(Buffer.from([0x1f, 0x8b, 0x08]));
      expect(compressed.status).toBe(415);
    });

    it("returns 400 for malformed JSON, control-only text, and options: null", async () => {
      const stub = makeStubService();
      const app = createHttpApp(stub);

      const badJson = await request(app)
        .post("/tts")
        .set("x-api-key", "test-secret-api-key")
        .set("Content-Type", "application/json")
        .send("{broken-json");
      expect(badJson.status).toBe(400);

      const controlOnly = await request(app)
        .post("/tts")
        .set("x-api-key", "test-secret-api-key")
        .set("Content-Type", "application/json")
        .send({ text: "\x07\x08   \x1b" });
      expect(controlOnly.status).toBe(400);

      const nullOptions = await request(app)
        .post("/tts")
        .set("x-api-key", "test-secret-api-key")
        .set("Content-Type", "application/json")
        .send({ text: "Hello", options: null });
      expect(nullOptions.status).toBe(400);
      expect(stub.synthesize).not.toHaveBeenCalled();
    });

    it("returns 429 when synthesis concurrency queue is full", async () => {
      const stub = makeStubService({
        synthesize: jest.fn().mockRejectedValue(new SynthesisBusyError()),
      });
      const app = createHttpApp(stub);

      const res = await request(app)
        .post("/tts")
        .set("x-api-key", "test-secret-api-key")
        .set("Content-Type", "application/json")
        .send({ text: "Hello busy world" });

      expect(res.status).toBe(429);
    });

    it("streams WAV audio from a custom output directory override and deletes the temp file after completion", async () => {
      let createdFile = "";
      const wavPayload = Buffer.from("RIFF....WAVEfmt test-audio-bytes");
      const stub = makeStubService({
        synthesize: jest.fn().mockImplementation(async () => {
          createdFile = allocateUniqueAudioFile("http-test", "chatterbox");
          fs.writeFileSync(createdFile, wavPayload);
          return createdFile;
        }),
      });
      const app = createHttpApp(stub);

      const res = await request(app)
        .post("/tts")
        .set("x-api-key", "test-secret-api-key")
        .set("Content-Type", "application/json")
        .send({ text: "Hello custom root" });

      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toContain("audio/wav");
      expect(Buffer.from(res.body)).toEqual(wavPayload);
      expect(createdFile).not.toBe("");

      // Wait briefly for server's async finally block to finish unlinking
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && fs.existsSync(createdFile)) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(fs.existsSync(createdFile)).toBe(false);
    });

    it("refuses to stream or delete a symlink pointing outside the owned audio root", async () => {
      const outsideSecret = path.join(tempRoot, "secret.wav");
      fs.writeFileSync(outsideSecret, "TOP_SECRET_DATA");

      const audioRoot = ensureAudioRootDir("chatterbox");
      const symlinkPath = path.join(audioRoot, "evil-link.wav");
      fs.symlinkSync(outsideSecret, symlinkPath);

      const stub = makeStubService({
        synthesize: jest.fn().mockResolvedValue(symlinkPath),
      });
      const app = createHttpApp(stub);

      const res = await request(app)
        .post("/tts")
        .set("x-api-key", "test-secret-api-key")
        .set("Content-Type", "application/json")
        .send({ text: "Hello symlink" });

      expect(res.status).toBe(500);
      expect(fs.existsSync(outsideSecret)).toBe(true);
      expect(fs.readFileSync(outsideSecret, "utf-8")).toBe("TOP_SECRET_DATA");
    });

    it("cleans up the temp WAV and closes file handle when a client disconnects mid-stream", async () => {
      let createdFile = "";
      // Create a 2MB WAV payload so streaming takes multiple chunks and allows mid-transfer abort
      const largePayload = Buffer.alloc(2 * 1024 * 1024, 0x41);
      const stub = makeStubService({
        synthesize: jest.fn().mockImplementation(async () => {
          createdFile = allocateUniqueAudioFile("http-abort", "chatterbox");
          fs.writeFileSync(createdFile, largePayload);
          return createdFile;
        }),
      });

      const server = await startApp(0, "127.0.0.1", stub);
      const port = (server.address() as net.AddressInfo).port;

      try {
        await new Promise<void>((resolve, reject) => {
          let done = false;
          const finish = (err?: Error) => {
            if (done) return;
            done = true;
            clearTimeout(guard);
            if (err) reject(err);
            else resolve();
          };
          const guard = setTimeout(
            () => finish(new Error("Timed out waiting for chunk")),
            5000
          );
          const req = http.request(
            {
              host: "127.0.0.1",
              port,
              path: "/tts",
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-api-key": "test-secret-api-key",
              },
            },
            (res) => {
              res.once("data", () => {
                // Abruptly disconnect after first chunk
                req.destroy();
                finish();
              });
            }
          );
          req.on("error", () => finish());
          req.write(JSON.stringify({ text: "Disconnect test" }));
          req.end();
        });

        // Wait briefly for server pipeline teardown + finally unlink
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && (!createdFile || fs.existsSync(createdFile))) {
          await new Promise((r) => setTimeout(r, 50));
        }

        expect(createdFile).not.toBe("");
        expect(fs.existsSync(createdFile)).toBe(false);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
