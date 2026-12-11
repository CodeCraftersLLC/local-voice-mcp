/**
 * Kokoro TTS Engine Implementation
 *
 * Wraps the Kokoro TTS Python library for text-to-speech synthesis.
 * Supports multiple languages, voices, voice blending, and adjustable speed.
 */

import { ChildProcess, spawn } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as https from "https";
import * as os from "os";
import * as path from "path";
import { pipeline } from "stream/promises";
import { logger } from "../utils/logger";
import {
  allocateUniqueAudioFile,
  isUncOrDevicePath,
} from "../utils/audio-root";
import { resolvePythonExecutable } from "../utils/python-discovery";
import {
  runSynthesisProcess,
  terminateChildProcess,
} from "../utils/child-process-runner";
import {
  ITTSEngine,
  SynthesisExecutionOptions,
  TTSOptions,
  TTSEngineStatus,
} from "./tts-engine.interface";
import { KOKORO_DEFAULTS, KOKORO_LIMITS } from "./tts-constants";

const KOKORO_MODEL_URL =
  "https://github.com/nazdridoy/kokoro-tts/releases/download/v1.0.0/kokoro-v1.0.onnx";
const KOKORO_VOICES_URL =
  "https://github.com/nazdridoy/kokoro-tts/releases/download/v1.0.0/voices-v1.0.bin";

const MIN_VALID_ARTIFACT_BYTES = 1024;
const MAX_REDIRECTS = 5;

export class KokoroEngine implements ITTSEngine {
  readonly engineName = "kokoro";

  private pythonPath: string;
  private scriptPath: string;
  private envReady: boolean = false;
  private readyPromise: Promise<void> | null = null;
  private lastInitError?: string;
  private resolvedModelPath: string | null = null;
  private resolvedVoicesPath: string | null = null;
  private activeChildren: Set<ChildProcess> = new Set();

  constructor() {
    this.pythonPath = this.resolvePythonPath();
    this.scriptPath = path.join(__dirname, "../../scripts/kokoro_runner.py");
  }

  private resolvePythonPath(): string {
    return resolvePythonExecutable([process.env.PYTHON_PATH]);
  }

  async ensureReady(): Promise<void> {
    if (this.envReady) {
      return;
    }
    if (this.readyPromise) {
      return this.readyPromise;
    }

    this.readyPromise = this.setupEnvironment().catch((error) => {
      this.readyPromise = null;
      throw error;
    });
    return this.readyPromise;
  }

  private async setupEnvironment(): Promise<void> {
    try {
      this.pythonPath = this.resolvePythonPath();
      if (!fs.existsSync(this.scriptPath)) {
        throw new Error(
          `Kokoro Python script not found at: ${this.scriptPath}`
        );
      }

      await this.ensureModelFiles();
      await this.verifyDependencies();

      this.envReady = true;
      this.lastInitError = undefined;
      logger.log("[KokoroEngine] Environment setup complete");
    } catch (error) {
      this.envReady = false;
      const msg = `Failed to initialize Kokoro engine: ${
        error instanceof Error ? error.message : "Unknown error"
      }`;
      this.lastInitError = msg;
      throw new Error(msg);
    }
  }

  private isValidArtifactFile(
    filePath: string,
    minBytes: number = MIN_VALID_ARTIFACT_BYTES
  ): boolean {
    try {
      if (!fs.existsSync(filePath)) {
        return false;
      }
      const stat =
        typeof fs.lstatSync === "function"
          ? fs.lstatSync(filePath)
          : fs.statSync(filePath);
      if (!stat) {
        return false;
      }
      if (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink()) {
        return false;
      }
      if (typeof stat.isFile === "function" && !stat.isFile()) {
        return false;
      }
      return stat.size === undefined || stat.size >= minBytes;
    } catch {
      return false;
    }
  }

  private validateOperatorArtifactPath(
    rawPath: string,
    envName: string
  ): string {
    if (rawPath.includes("\0") || isUncOrDevicePath(rawPath)) {
      throw new Error(`Invalid ${envName}: "${rawPath}"`);
    }
    const resolved = path.resolve(rawPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(
        `Configured ${envName} file does not exist: "${resolved}"`
      );
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || (stat.size !== undefined && stat.size === 0)) {
      throw new Error(
        `Configured ${envName} must be a non-empty regular file: "${resolved}"`
      );
    }
    return resolved;
  }

  private async ensureModelFiles(): Promise<void> {
    const cacheDir = path.join(os.homedir(), ".cache", "kokoro-tts");
    const envModelPath = process.env.KOKORO_MODEL_PATH?.trim();
    const envVoicesPath = process.env.KOKORO_VOICES_PATH?.trim();

    const downloads: Promise<void>[] = [];

    // Resolve operator-configured model path FIRST without overwriting env vars
    if (envModelPath) {
      this.resolvedModelPath = this.validateOperatorArtifactPath(
        envModelPath,
        "KOKORO_MODEL_PATH"
      );
      logger.log("[KokoroEngine] Using configured KOKORO_MODEL_PATH");
    } else {
      if (!fs.existsSync(cacheDir)) {
        fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      }
      const defaultModelPath = path.join(cacheDir, "kokoro-v1.0.onnx");
      this.resolvedModelPath = defaultModelPath;
      if (!this.isValidArtifactFile(defaultModelPath)) {
        if (fs.existsSync(defaultModelPath)) {
          logger.warn(
            "[KokoroEngine] Removing incomplete cached model file before re-downloading"
          );
          try {
            fs.unlinkSync(defaultModelPath);
          } catch {
            // Ignore
          }
        }
        logger.log("[KokoroEngine] Downloading kokoro-v1.0.onnx (~90MB)...");
        downloads.push(
          this.downloadFile(KOKORO_MODEL_URL, defaultModelPath)
        );
      } else {
        logger.log("[KokoroEngine] Cached model file validated");
      }
    }

    if (envVoicesPath) {
      this.resolvedVoicesPath = this.validateOperatorArtifactPath(
        envVoicesPath,
        "KOKORO_VOICES_PATH"
      );
      logger.log("[KokoroEngine] Using configured KOKORO_VOICES_PATH");
    } else {
      if (!fs.existsSync(cacheDir)) {
        fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      }
      const defaultVoicesPath = path.join(cacheDir, "voices-v1.0.bin");
      this.resolvedVoicesPath = defaultVoicesPath;
      if (!this.isValidArtifactFile(defaultVoicesPath)) {
        if (fs.existsSync(defaultVoicesPath)) {
          logger.warn(
            "[KokoroEngine] Removing incomplete cached voices file before re-downloading"
          );
          try {
            fs.unlinkSync(defaultVoicesPath);
          } catch {
            // Ignore
          }
        }
        logger.log("[KokoroEngine] Downloading voices-v1.0.bin (~13MB)...");
        downloads.push(
          this.downloadFile(KOKORO_VOICES_URL, defaultVoicesPath)
        );
      } else {
        logger.log("[KokoroEngine] Cached voices file validated");
      }
    }

    if (downloads.length > 0) {
      await Promise.all(downloads);
      logger.log("[KokoroEngine] Model files downloaded and verified");
    }
  }

  /**
   * Atomically download a remote artifact into a unique sibling temp file,
   * validating HTTP status, byte completeness, and non-zero size before renaming.
   */
  public async downloadFile(
    url: string,
    dest: string,
    redirectsRemaining: number = MAX_REDIRECTS
  ): Promise<void> {
    const destDir = path.dirname(dest);
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    }

    const response = await new Promise<import("http").IncomingMessage>(
      (resolve, reject) => {
        const req = https.get(url, (res) => {
          resolve(res);
        });
        req.on("error", reject);
      }
    );

    const statusCode = response.statusCode ?? 0;
    if (
      statusCode === 301 ||
      statusCode === 302 ||
      statusCode === 303 ||
      statusCode === 307 ||
      statusCode === 308
    ) {
      const location = response.headers.location;
      response.resume();
      if (!location) {
        throw new Error(
          `Redirect response (HTTP ${statusCode}) missing Location header`
        );
      }
      if (redirectsRemaining <= 0) {
        throw new Error(`Too many redirects while downloading ${path.basename(dest)}`);
      }
      const nextUrl = new URL(location, url).toString();
      return this.downloadFile(nextUrl, dest, redirectsRemaining - 1);
    }

    if (statusCode !== 200) {
      response.resume();
      throw new Error(
        `Failed to download ${path.basename(dest)}: HTTP ${statusCode}`
      );
    }

    const expectedBytes = parseInt(
      String(response.headers["content-length"] || "0"),
      10
    );
    const tmpDest = `${dest}.${crypto.randomUUID()}.tmp`;
    let downloadedBytes = 0;
    let lastLoggedPercent = 0;

    response.on("data", (chunk: Buffer) => {
      downloadedBytes += chunk.length;
      if (expectedBytes > 0) {
        const percent = (downloadedBytes / expectedBytes) * 100;
        if (Math.floor(percent / 10) > Math.floor(lastLoggedPercent / 10)) {
          const mb = (downloadedBytes / 1024 / 1024).toFixed(1);
          logger.log(
            `[KokoroEngine] Downloaded ${mb}MB (${percent.toFixed(1)}%)`
          );
          lastLoggedPercent = percent;
        }
      }
    });

    const fileStream = fs.createWriteStream(tmpDest, {
      flags: "wx",
      mode: 0o600,
    });

    try {
      await pipeline(response, fileStream);

      if (downloadedBytes === 0) {
        throw new Error(`Downloaded artifact is empty: ${path.basename(dest)}`);
      }
      if (expectedBytes > 0 && downloadedBytes !== expectedBytes) {
        throw new Error(
          `Incomplete download for ${path.basename(dest)}: received ${downloadedBytes} of ${expectedBytes} bytes`
        );
      }

      fs.renameSync(tmpDest, dest);
      logger.log(`[KokoroEngine] Download complete: ${path.basename(dest)}`);
    } catch (err) {
      try {
        if (fs.existsSync(tmpDest)) {
          fs.unlinkSync(tmpDest);
        }
      } catch {
        // Ignore cleanup errors
      }
      throw err;
    }
  }

  private async verifyDependencies(): Promise<void> {
    return new Promise((resolve, reject) => {
      // Rely strictly on exit code (no Unicode characters that break cp1252 pipes)
      const checkProcess = spawn(this.pythonPath, [
        "-c",
        "import kokoro_onnx, soundfile, numpy",
      ]);

      let errorOutput = "";

      checkProcess.stderr?.on("data", (data) => {
        errorOutput += data.toString();
      });

      checkProcess.on("close", async (code) => {
        if (code === 0) {
          logger.log(
            "[KokoroEngine] All required Python dependencies are installed"
          );
          resolve();
        } else {
          logger.log(
            "[KokoroEngine] Dependencies not found, installing automatically..."
          );
          try {
            await this.installDependencies();
            logger.log("[KokoroEngine] Dependencies installed successfully");
            resolve();
          } catch (installError) {
            reject(installError);
          }
        }
      });

      checkProcess.on("error", (error) => {
        reject(
          new Error(
            `Failed to verify Kokoro dependencies (${errorOutput.trim() || error.message})`
          )
        );
      });
    });
  }

  private async installDependencies(): Promise<void> {
    return new Promise((resolve, reject) => {
      logger.log(
        "[KokoroEngine] Installing kokoro-onnx, soundfile, and numpy..."
      );

      const requirementsPath = path.join(
        __dirname,
        "../../scripts/requirements-kokoro.txt"
      );
      const installProcess = spawn(this.pythonPath, [
        "-m",
        "pip",
        "install",
        "-q",
        "-r",
        requirementsPath,
      ]);

      let errorOutput = "";

      installProcess.stderr?.on("data", (data) => {
        errorOutput += data.toString();
        const msg = data.toString().trim();
        if (
          msg.toLowerCase().includes("error") ||
          msg.toLowerCase().includes("warning")
        ) {
          logger.warn("[KokoroEngine] Install stderr:", msg);
        }
      });

      installProcess.on("close", (code) => {
        if (code === 0) {
          logger.log("[KokoroEngine] Python packages installed successfully");
          resolve();
        } else {
          reject(
            new Error(
              `Failed to install Kokoro dependencies automatically.\n` +
                `Please install manually:\n` +
                `  pip install kokoro-onnx soundfile numpy\n\n` +
                `Error details: ${errorOutput || "Unknown installation error"}`
            )
          );
        }
      });

      installProcess.on("error", (error) => {
        reject(
          new Error(
            `Failed to run pip installer: ${error.message}\n` +
              `Please install dependencies manually:\n` +
              `  pip install kokoro-onnx soundfile numpy`
          )
        );
      });
    });
  }

  async synthesize(
    text: string,
    options: TTSOptions = {},
    execOptions?: SynthesisExecutionOptions
  ): Promise<string> {
    if (!this.envReady) {
      throw new Error("Kokoro engine is not ready. Call ensureReady() first.");
    }

    this.validateOptions(options);

    if (typeof text !== "string" || text.includes("\0")) {
      throw new Error("Text must be a non-empty string without NUL bytes");
    }
    const cleanedText = text
      .replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
      .trim();
    if (cleanedText.length === 0) {
      throw new Error("Text must be a non-empty string");
    }

    const maxCharacters = parseInt(
      process.env.KOKORO_MAX_CHARACTERS || String(KOKORO_DEFAULTS.MAX_CHARACTERS),
      10
    );
    if (cleanedText.length > maxCharacters) {
      throw new Error(
        `Text exceeds maximum character limit of ${maxCharacters} characters. Current length: ${cleanedText.length}`
      );
    }

    const speed =
      options?.speed ??
      parseFloat(process.env.KOKORO_SPEED || String(KOKORO_DEFAULTS.SPEED));
    const language =
      options?.language ??
      (process.env.KOKORO_LANGUAGE || KOKORO_DEFAULTS.LANGUAGE);
    const voice =
      options?.voice ??
      (process.env.KOKORO_VOICE || KOKORO_DEFAULTS.VOICE);

    // Model and voice paths come strictly from operator configuration / engine init
    const modelPath =
      this.resolvedModelPath ||
      process.env.KOKORO_MODEL_PATH?.trim() ||
      path.join(os.homedir(), ".cache", "kokoro-tts", "kokoro-v1.0.onnx");
    const voicesPath =
      this.resolvedVoicesPath ||
      process.env.KOKORO_VOICES_PATH?.trim() ||
      path.join(os.homedir(), ".cache", "kokoro-tts", "voices-v1.0.bin");

    const outputFile = allocateUniqueAudioFile("kokoro-tts", "kokoro");

    // Pass speech text over stdin (never in process argv or logs)
    const args = [
      this.scriptPath,
      "--text-stdin",
      "--output",
      outputFile,
      "--speed",
      String(speed),
      "--lang",
      language,
      "--voice",
      voice,
      "--model",
      modelPath,
      "--voices",
      voicesPath,
    ];

    return runSynthesisProcess({
      engineName: this.engineName,
      pythonPath: this.pythonPath,
      args,
      stdinText: cleanedText,
      outputFile,
      activeChildren: this.activeChildren,
      signal: execOptions?.signal,
      timeoutMs: execOptions?.timeoutMs,
    });
  }

  async getStatus(): Promise<TTSEngineStatus> {
    return {
      ready: this.envReady,
      initializing: !this.envReady && this.readyPromise !== null,
      ...(this.lastInitError && { error: this.lastInitError }),
      capabilities: [
        "multi-language",
        "multi-voice",
        "voice-blending",
        "speed-control",
        "long-form-content",
        "gpu-support",
      ],
      version: "1.0.0",
      engineName: this.engineName,
    };
  }

  validateOptions(options: TTSOptions): void {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new Error("Options must be an object");
    }

    if (
      options.model_path !== undefined ||
      options.voices_path !== undefined
    ) {
      throw new Error(
        "Per-request model_path and voices_path are not permitted; configure KOKORO_MODEL_PATH and KOKORO_VOICES_PATH on the server instead."
      );
    }

    if (
      options.speed !== undefined &&
      (typeof options.speed !== "number" ||
        !Number.isFinite(options.speed) ||
        options.speed < KOKORO_LIMITS.SPEED_MIN ||
        options.speed > KOKORO_LIMITS.SPEED_MAX)
    ) {
      throw new Error(
        `Speed must be between ${KOKORO_LIMITS.SPEED_MIN} and ${KOKORO_LIMITS.SPEED_MAX}`
      );
    }

    if (
      options.language !== undefined &&
      (typeof options.language !== "string" || options.language.trim().length === 0)
    ) {
      throw new Error("Language must be a non-empty string");
    }

    if (
      options.voice !== undefined &&
      (typeof options.voice !== "string" || options.voice.trim().length === 0)
    ) {
      throw new Error("Voice must be a non-empty string");
    }
  }

  async shutdown(): Promise<void> {
    this.envReady = false;
    this.readyPromise = null;
    const children = Array.from(this.activeChildren);
    await Promise.all(children.map((child) => terminateChildProcess(child)));
    this.activeChildren.clear();
  }
}
