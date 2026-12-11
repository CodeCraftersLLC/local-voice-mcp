import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { logger } from "../utils/logger";
import { loadUserConfig } from "../utils/user-config";
import {
  allocateUniqueAudioFile,
  getConfiguredAudioRootDir,
  isPathInsideRoot,
  isUncOrDevicePath,
  validateContainedAudioPath,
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
import { COMMON_CONSTANTS } from "./tts-constants";

const ALLOWED_REFERENCE_EXTENSIONS: readonly string[] =
  COMMON_CONSTANTS.ALLOWED_AUDIO_EXTENSIONS;

export class ChatterboxEngine implements ITTSEngine {
  readonly engineName = "chatterbox";

  private pythonPath: string;
  private scriptPath: string;
  private packageRoot: string;
  private bundledReferenceAudioPath: string;
  private envReady: boolean = false;
  private lastInitError?: string;
  private activeChildren: Set<ChildProcess> = new Set();

  constructor() {
    this.pythonPath = this.resolvePythonPath();
    this.packageRoot = path.resolve(__dirname, "../..");
    this.scriptPath = path.join(this.packageRoot, "scripts/tts_runner.py");
    this.bundledReferenceAudioPath = path.join(
      this.packageRoot,
      "female-reference-voice.wav"
    );
  }

  private resolvePythonPath(): string {
    return resolvePythonExecutable([
      process.env.PYTHON_PATH,
      process.env.CHATTERBOX_PYTHON_PATH,
    ]);
  }

  /**
   * Get the path to the bundled reference audio file.
   * Public for testing purposes.
   */
  public getBundledReferenceAudioPath(): string {
    return this.bundledReferenceAudioPath;
  }

  /**
   * Probe the configured Python interpreter, runner script, and selected backend
   * imports (MLX or PyTorch + Chatterbox). Only marks the engine ready when the
   * probe succeeds.
   */
  async ensureReady(): Promise<void> {
    this.pythonPath = this.resolvePythonPath();

    if (!fs.existsSync(this.scriptPath)) {
      const msg = `Chatterbox runner script not found at: ${this.scriptPath}`;
      this.envReady = false;
      this.lastInitError = msg;
      throw new Error(msg);
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let stderrOutput = "";
      let stdoutOutput = "";

      const probe = spawn(this.pythonPath, [this.scriptPath, "--check-env"], {
        stdio: ["ignore", "pipe", "pipe"],
      });

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        try {
          probe.kill("SIGTERM");
        } catch {
          // Ignore
        }
        const msg = `Chatterbox environment check timed out using interpreter "${this.pythonPath}"`;
        this.envReady = false;
        this.lastInitError = msg;
        reject(new Error(msg));
      }, 15_000);
      if (typeof timer.unref === "function") {
        timer.unref();
      }

      if (probe.stdout) {
        probe.stdout.on("data", (d: Buffer | string) => {
          stdoutOutput += d.toString();
        });
      }
      if (probe.stderr) {
        probe.stderr.on("data", (d: Buffer | string) => {
          stderrOutput += d.toString();
        });
      }

      probe.on("error", (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        const msg = `Configured Python interpreter "${this.pythonPath}" could not be executed: ${err.message}`;
        this.envReady = false;
        this.lastInitError = msg;
        reject(new Error(msg));
      });

      probe.on("close", (code: number | null) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          this.envReady = true;
          this.lastInitError = undefined;
          logger.log(
            `[ChatterboxEngine] Readiness probe succeeded (${stdoutOutput.trim() || "ok"})`
          );
          resolve();
        } else {
          const detail =
            stderrOutput.trim() ||
            stdoutOutput.trim() ||
            `exited with code ${code}`;
          const msg = `Chatterbox backend is not ready (${this.pythonPath}): ${detail}`;
          this.envReady = false;
          this.lastInitError = msg;
          reject(new Error(msg));
        }
      });
    });
  }

  async getStatus(): Promise<TTSEngineStatus> {
    return {
      ready: this.envReady,
      ...(this.lastInitError && { error: this.lastInitError }),
      capabilities: [
        "voice-cloning",
        "paralinguistic-tags",
        "reference-audio",
        "cross-platform",
        "multi-architecture",
      ],
      version: "0.2.0",
      engineName: this.engineName,
    };
  }

  validateOptions(options: TTSOptions): void {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new Error("Options must be an object");
    }
    if (
      options.referenceAudio !== undefined &&
      typeof options.referenceAudio !== "string"
    ) {
      throw new Error("referenceAudio must be a string");
    }
  }

  async shutdown(): Promise<void> {
    this.envReady = false;
    const children = Array.from(this.activeChildren);
    await Promise.all(children.map((child) => terminateChildProcess(child)));
    this.activeChildren.clear();
  }

  /**
   * Sanitize speech text for synthesis over stdin.
   * Accepts full Unicode prose, newlines, slashes, double dashes, and smart quotes;
   * rejects embedded NUL bytes and empty/control-only inputs.
   */
  public sanitizeText(val: unknown): string {
    if (typeof val !== "string") {
      throw new Error("Text must be a non-empty string");
    }
    if (val.includes("\0")) {
      throw new Error("Text cannot contain NUL bytes");
    }
    // Strip disallowed ASCII control characters while preserving \t, \n, \r and all Unicode
    const cleaned = val
      .replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
      .trim();
    if (cleaned.length === 0) {
      throw new Error("Text must be a non-empty string");
    }
    return cleaned;
  }

  /**
   * Backwards-compatible argument sanitizer for non-file values.
   * Rejects embedded NUL bytes and empty values (unless allowEmpty is true),
   * while accepting ordinary Unicode text.
   */
  public sanitizeArg(val: unknown, allowEmpty: boolean = false): string {
    if (typeof val !== "string" && typeof val !== "number") {
      throw new Error("Argument must be a string or number");
    }
    const strVal = String(val);
    if (strVal.includes("\0")) {
      throw new Error("Argument cannot contain NUL bytes");
    }
    if (!allowEmpty && strVal.trim().length === 0) {
      throw new Error("Argument cannot be empty");
    }
    return strVal;
  }

  /**
   * Validate an audio file path strictly contained inside the private owned audio root.
   * Public for testing purposes.
   */
  public validateAudioPath(filePath: string): string {
    if (!filePath || typeof filePath !== "string" || filePath.includes("..")) {
      throw new Error(`Path traversal detected: ${filePath}`);
    }

    const ext = path.extname(filePath).toLowerCase();
    if (!ALLOWED_REFERENCE_EXTENSIONS.includes(ext)) {
      throw new Error(
        `Unsupported audio format: ${ext}. Allowed: ${ALLOWED_REFERENCE_EXTENSIONS.join(
          ", "
        )}`
      );
    }

    const { canonicalPath } = validateContainedAudioPath(filePath, "chatterbox");
    return canonicalPath;
  }

  private getApprovedReferenceRoots(): string[] {
    const explicitRoot =
      process.env.TTS_REFERENCE_AUDIO_DIR?.trim() ||
      process.env.CHATTERBOX_REFERENCE_AUDIO_DIR?.trim();
    if (explicitRoot) {
      if (isUncOrDevicePath(explicitRoot) || explicitRoot.includes("\0")) {
        throw new Error(
          `Invalid TTS_REFERENCE_AUDIO_DIR configuration: ${explicitRoot}`
        );
      }
      return [path.resolve(explicitRoot)];
    }

    return [
      this.packageRoot,
      getConfiguredAudioRootDir("chatterbox"),
      os.homedir(),
      process.cwd(),
    ];
  }

  private isInsideAnyRoot(targetPath: string, roots: string[]): boolean {
    const resolvedTarget = path.resolve(targetPath);
    for (const root of roots) {
      const resolvedRoot = path.resolve(root);
      if (resolvedTarget === resolvedRoot || isPathInsideRoot(resolvedTarget, resolvedRoot)) {
        return true;
      }
      try {
        if (typeof fs.realpathSync === "function") {
          const realRoot = fs.realpathSync(resolvedRoot);
          if (resolvedTarget === realRoot || isPathInsideRoot(resolvedTarget, realRoot)) {
            return true;
          }
        }
      } catch {
        // Ignore non-existent optional root
      }
    }
    return false;
  }

  /**
   * Validate reference audio file path before any filesystem access:
   * - Rejects UNC/device paths and path traversal BEFORE touching the filesystem
   * - Validates audio file extension BEFORE touching the filesystem
   * - Restricts caller-supplied paths to approved local roots (and prevents symlink escape)
   */
  public validateReferenceAudioPath(
    filePath: string,
    isOperatorConfigured: boolean = false
  ): string {
    if (!filePath || typeof filePath !== "string" || filePath.trim().length === 0) {
      throw new Error("Reference audio path must be a non-empty string");
    }

    if (filePath.includes("\0")) {
      throw new Error("Reference audio path cannot contain NUL bytes");
    }

    // Reject Windows UNC / network shares / device paths BEFORE any filesystem access
    if (isUncOrDevicePath(filePath)) {
      throw new Error(
        "Network (UNC) and device paths are not allowed for reference audio"
      );
    }

    // Reject path traversal segments
    if (filePath.split(/[/\\]/).includes("..")) {
      throw new Error(
        "Path traversal sequences (..) are not allowed in reference audio paths"
      );
    }

    // Validate extension BEFORE any filesystem call
    const ext = path.extname(filePath).toLowerCase();
    if (!ALLOWED_REFERENCE_EXTENSIONS.includes(ext)) {
      throw new Error(
        `Unsupported reference audio format: ${ext}. Supported formats: ${ALLOWED_REFERENCE_EXTENSIONS.join(
          ", "
        )}. File: ${filePath}`
      );
    }

    const resolvedPath = path.resolve(filePath);
    const normalizedPath = path.normalize(resolvedPath);

    // Enforce approved local root containment BEFORE any filesystem access for caller-supplied paths
    const approvedRoots = this.getApprovedReferenceRoots();
    if (
      !isOperatorConfigured &&
      normalizedPath !== path.normalize(this.bundledReferenceAudioPath) &&
      !this.isInsideAnyRoot(normalizedPath, approvedRoots)
    ) {
      throw new Error(
        `Reference audio path is outside approved local directories: ${filePath}`
      );
    }

    if (!fs.existsSync(normalizedPath)) {
      throw new Error(
        `Reference audio file not found: ${filePath} (resolved to: ${normalizedPath})`
      );
    }

    let stats: fs.Stats;
    try {
      stats = fs.statSync(normalizedPath);
    } catch (error) {
      throw new Error(
        `Cannot access reference audio file: ${filePath}. Error: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    if (!stats.isFile()) {
      throw new Error(
        `Reference audio path is not a file: ${filePath} (resolved to: ${normalizedPath})`
      );
    }

    // Verify canonical realpath (catches symlinks escaping approved local roots)
    let canonicalPath = normalizedPath;
    if (typeof fs.realpathSync === "function") {
      try {
        canonicalPath = fs.realpathSync(normalizedPath);
      } catch {
        canonicalPath = normalizedPath;
      }
    }

    if (
      !isOperatorConfigured &&
      canonicalPath !== path.normalize(this.bundledReferenceAudioPath) &&
      !this.isInsideAnyRoot(canonicalPath, approvedRoots)
    ) {
      throw new Error(
        `Reference audio path resolves outside approved local directories: ${filePath}`
      );
    }

    logger.log("Validated reference audio file");
    return canonicalPath;
  }

  async synthesize(
    text: string,
    options: TTSOptions = {},
    execOptions?: SynthesisExecutionOptions
  ): Promise<string> {
    this.validateOptions(options);
    const cleanedText = this.sanitizeText(text);

    const maxCharacters = parseInt(
      process.env.CHATTERBOX_MAX_CHARACTERS || "2000",
      10
    );
    if (cleanedText.length > maxCharacters) {
      throw new Error(
        `Text exceeds maximum character limit of ${maxCharacters} characters. Current length: ${cleanedText.length}`
      );
    }

    const callerReferenceAudio = options?.referenceAudio;
    const envReferenceAudio = process.env.CHATTERBOX_REFERENCE_AUDIO || "";
    const referenceAudio = callerReferenceAudio || envReferenceAudio;
    const isOperatorReference = !callerReferenceAudio && Boolean(envReferenceAudio);

    let validatedReferenceAudio = "";
    if (referenceAudio) {
      try {
        validatedReferenceAudio = this.validateReferenceAudioPath(
          referenceAudio,
          isOperatorReference
        );
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown error";
        logger.warn(
          `Reference audio validation failed: ${message}. Trying bundled reference audio.`
        );
        validatedReferenceAudio = "";
      }
    }

    if (!validatedReferenceAudio) {
      const userConfig = loadUserConfig();
      const useMaleVoice =
        typeof userConfig.useMaleVoice === "boolean"
          ? userConfig.useMaleVoice
          : process.env.USE_MALE_VOICE === "true";

      if (useMaleVoice) {
        logger.log(
          "USE_MALE_VOICE is enabled. Using default male voice instead of bundled female reference audio."
        );
      } else {
        try {
          if (fs.existsSync(this.bundledReferenceAudioPath)) {
            validatedReferenceAudio = this.bundledReferenceAudioPath;
          } else {
            logger.warn(
              `Bundled reference audio not found at: ${this.bundledReferenceAudioPath}. Using default voice.`
            );
          }
        } catch (error) {
          logger.warn(
            `Failed to access bundled reference audio: ${
              error instanceof Error ? error.message : "Unknown error"
            }. Using default voice.`
          );
        }
      }
    }

    const outputFile = allocateUniqueAudioFile("tts", "chatterbox");

    // Pass speech text over stdin (never in process argv or logs)
    const args = [this.scriptPath, "--text-stdin", "--output", outputFile];
    if (validatedReferenceAudio) {
      args.push("--reference_audio", validatedReferenceAudio);
    }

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
}
