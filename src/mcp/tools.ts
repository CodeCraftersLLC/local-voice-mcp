import { z } from "zod";
import { ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { TTSService } from "../core/tts-service.factory";
import { logger } from "../utils/logger";
import {
  getQuietModeStatus,
  getUserConfigPath,
  loadUserConfig,
} from "../utils/user-config";
import {
  ensureAudioRootDir,
  isOwnedAudioFile,
  registerOwnedAudioFile,
  untrackOwnedAudioFile,
  validateContainedAudioPath,
} from "../utils/audio-root";
import { SynthesisBusyError } from "../utils/synthesis-queue";
import { terminateChildProcess } from "../utils/child-process-runner";

/**
 * Constant PowerShell WPF playback script (NO string interpolation).
 * File path and volume are supplied strictly as environment variables
 * (`LOCAL_VOICE_PLAY_FILE` and `LOCAL_VOICE_PLAY_VOLUME`), preventing any
 * command injection or quoting breakage (including typographic quotes).
 * Uses a WPF DispatcherFrame to wait for MediaOpened -> MediaEnded/MediaFailed.
 */
export const WINDOWS_POWERSHELL_PLAY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName PresentationCore, WindowsBase",
  "$filePath = $env:LOCAL_VOICE_PLAY_FILE",
  "$vol = [double]$env:LOCAL_VOICE_PLAY_VOLUME",
  "if (-not $filePath) { [Console]::Error.WriteLine('Missing LOCAL_VOICE_PLAY_FILE'); exit 1 }",
  "$player = New-Object System.Windows.Media.MediaPlayer",
  "$player.Volume = $vol",
  "$frame = New-Object System.Windows.Threading.DispatcherFrame",
  "$script:failed = $false",
  "$script:errMsg = ''",
  "$player.add_MediaOpened({ $player.Play() })",
  "$player.add_MediaEnded({ $frame.Continue = $false })",
  "$player.add_MediaFailed({ param($s, $e); $script:failed = $true; if ($e -and $e.ErrorException) { $script:errMsg = $e.ErrorException.Message }; $frame.Continue = $false })",
  "$player.Open([System.Uri]::new($filePath))",
  "[System.Windows.Threading.Dispatcher]::PushFrame($frame)",
  "$player.Close()",
  "if ($script:failed) { if ($script:errMsg) { [Console]::Error.WriteLine($script:errMsg) } else { [Console]::Error.WriteLine('Media playback failed') }; exit 1 }",
].join("; ");

const MIN_PLAYBACK_TIMEOUT_MS = 60_000;
const PLAYBACK_DURATION_BUFFER_MS = 30_000;
const DEFAULT_MAX_PLAYBACK_TIMEOUT_MS = 1_800_000; // 30 minutes

/**
 * Estimate a safe playback timeout in milliseconds based on audio file metadata
 * so healthy clips longer than 30 seconds are never cut off prematurely.
 */
export function estimatePlaybackTimeoutMs(filePath: string): number {
  const maxEnv = parseInt(process.env.PLAYBACK_MAX_TIMEOUT_MS || "", 10);
  const maxTimeoutMs =
    Number.isInteger(maxEnv) && maxEnv >= MIN_PLAYBACK_TIMEOUT_MS
      ? maxEnv
      : DEFAULT_MAX_PLAYBACK_TIMEOUT_MS;

  try {
    const stat = fs.statSync(filePath);
    const fileSize = typeof stat?.size === "number" ? stat.size : 0;
    if (fileSize <= 0) {
      return MIN_PLAYBACK_TIMEOUT_MS;
    }

    const ext = path.extname(filePath).toLowerCase();
    let estimatedDurationMs = 0;

    if (ext === ".wav" && typeof fs.openSync === "function" && typeof fs.readSync === "function") {
      try {
        const fd = fs.openSync(filePath, "r");
        try {
          const header = Buffer.alloc(44);
          const bytesRead = fs.readSync(fd, header, 0, 44, 0);
          if (
            bytesRead >= 32 &&
            header.toString("ascii", 0, 4) === "RIFF" &&
            header.toString("ascii", 8, 12) === "WAVE"
          ) {
            const byteRate = header.readUInt32LE(28);
            if (byteRate > 0) {
              const dataBytes = Math.max(0, fileSize - 44);
              estimatedDurationMs = Math.ceil((dataBytes / byteRate) * 1000);
            }
          }
        } finally {
          if (typeof fs.closeSync === "function") {
            fs.closeSync(fd);
          }
        }
      } catch {
        // Fall through to conservative size-based estimate
      }
    }

    if (estimatedDurationMs <= 0) {
      // Conservative estimate assuming ~64 kbps (8,000 bytes/sec)
      estimatedDurationMs = Math.ceil((fileSize / 8000) * 1000);
    }

    return Math.min(
      maxTimeoutMs,
      Math.max(MIN_PLAYBACK_TIMEOUT_MS, estimatedDurationMs + PLAYBACK_DURATION_BUFFER_MS)
    );
  } catch {
    return MIN_PLAYBACK_TIMEOUT_MS;
  }
}

/**
 * Helper to create a standardized error response object
 */
function createErrorResponse(
  errorType: string,
  message: string,
  details?: Record<string, any>
) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: false,
            error: errorType,
            message,
            timestamp: new Date().toISOString(),
            ...details,
          },
          null,
          2
        ),
      },
    ],
    isError: true,
  };
}

/**
 * TTS Tool Implementation for MCP
 */
export class TTSTools {
  private ttsService: TTSService;
  private activePlayers: Set<ChildProcess> = new Set();

  constructor(ttsService?: TTSService) {
    this.ttsService = ttsService || new TTSService();
  }

  /**
   * Ensure the TTS service is ready
   */
  async ensureReady(): Promise<void> {
    await this.ttsService.ensureReady();
  }

  /**
   * Trigger background initialization so MCP stdio handshake is never blocked
   * by cold downloads (e.g. Kokoro ONNX models).
   */
  startBackgroundInitialization(): void {
    if (typeof (this.ttsService as any).startBackgroundInitialization === "function") {
      this.ttsService.startBackgroundInitialization();
    }
  }

  /**
   * Shutdown active synthesis workers and playback processes.
   */
  async shutdown(): Promise<void> {
    const players = Array.from(this.activePlayers);
    await Promise.all(players.map((p) => terminateChildProcess(p)));
    this.activePlayers.clear();
    if (typeof (this.ttsService as any).shutdown === "function") {
      await this.ttsService.shutdown();
    }
  }

  /**
   * Text-to-Speech synthesis tool
   * Converts text to speech and returns the audio file path
   */
  async synthesizeText(params: {
    text: string;
    referenceAudio?: string;
    speed?: number;
    language?: string;
    voice?: string;
    model_path?: string;
    voices_path?: string;
  }): Promise<{
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
  }> {
    const {
      text,
      referenceAudio: rawReferenceAudioPath,
      speed,
      language,
      voice,
      model_path,
      voices_path,
    } = params;

    if (!text || typeof text !== "string" || text.trim().length === 0) {
      return createErrorResponse(
        "Invalid input",
        "Text parameter is required and cannot be empty"
      );
    }

    if (text.includes("\0")) {
      return createErrorResponse(
        "Invalid input",
        "Text parameter cannot contain NUL bytes"
      );
    }

    if (model_path !== undefined || voices_path !== undefined) {
      return createErrorResponse(
        "Invalid input",
        "Per-request model_path and voices_path are not permitted; configure KOKORO_MODEL_PATH and KOKORO_VOICES_PATH on the server instead."
      );
    }

    const engineType = this.ttsService.getEngineType();
    const isKokoro = engineType === "kokoro";
    const maxCharsEnvName = isKokoro
      ? "KOKORO_MAX_CHARACTERS"
      : "CHATTERBOX_MAX_CHARACTERS";
    const defaultMaxChars = isKokoro ? 5000 : 2000;
    let maxCharacters = parseInt(
      process.env[maxCharsEnvName] || String(defaultMaxChars),
      10
    );
    if (isNaN(maxCharacters) || maxCharacters <= 0) {
      logger.warn(
        `Invalid ${maxCharsEnvName}, defaulting to ${defaultMaxChars}.`
      );
      maxCharacters = defaultMaxChars;
    }
    if (text.length > maxCharacters) {
      return createErrorResponse(
        "Text too long",
        `Text exceeds maximum character limit of ${maxCharacters} characters.`,
        {
          maxCharacters,
          currentLength: text.length,
        }
      );
    }

    const synthOptions: Record<string, unknown> = {};
    if (rawReferenceAudioPath !== undefined) {
      synthOptions.referenceAudio = rawReferenceAudioPath;
    }
    if (speed !== undefined) {
      synthOptions.speed = speed;
    }
    if (language !== undefined) {
      synthOptions.language = language;
    }
    if (voice !== undefined) {
      synthOptions.voice = voice;
    }

    try {
      ensureAudioRootDir(engineType);
      const audioPath = await this.ttsService.synthesize(text, synthOptions);

      // Canonical containment check against the configured private audio root
      const { canonicalPath } = validateContainedAudioPath(
        audioPath,
        engineType
      );
      registerOwnedAudioFile(canonicalPath);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: true,
                message: "Speech synthesis completed successfully",
                audioFile: audioPath,
                textLength: text.length,
                audioFormat: "wav",
                engine: engineType,
                engineName: this.ttsService.getEngineName(),
                options: Object.fromEntries(
                  Object.entries({
                    speed,
                    language,
                    voice,
                  }).filter(([_, v]) => v !== undefined)
                ),
                generatedAt: new Date().toISOString(),
              },
              null,
              2
            ),
          },
        ],
      };
    } catch (error) {
      if (error instanceof SynthesisBusyError) {
        return createErrorResponse("Service Busy", error.message, {
          code: error.code,
          retryable: true,
        });
      }
      logger.error("TTS synthesis error:", error);
      return createErrorResponse(
        "TTS synthesis failed",
        error instanceof Error ? error.message : "Unknown error"
      );
    }
  }

  /**
   * Get TTS service status promptly without blocking on cold Kokoro downloads.
   */
  async getStatus(): Promise<{
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
  }> {
    const engineType = this.ttsService.getEngineType();
    try {
      let status = await this.ttsService.getStatus();

      if (!status.ready && status.initializing) {
        const userConfig = loadUserConfig();
        const quietStatus = getQuietModeStatus(userConfig);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  success: true,
                  status: "initializing",
                  message:
                    "TTS service is currently initializing (downloading models or checking dependencies)",
                  timestamp: new Date().toISOString(),
                  engine: engineType,
                  service: {
                    name: status.engineName,
                    version: status.version,
                    capabilities: status.capabilities,
                    ready: false,
                    initializing: true,
                  },
                  playback: {
                    quietMode: quietStatus.active,
                    ...(quietStatus.reason && { quietReason: quietStatus.reason }),
                    ...(quietStatus.quietUntil && {
                      quietUntil: quietStatus.quietUntil,
                    }),
                    configuredVolume: userConfig.volume ?? null,
                    configFile: getUserConfigPath(),
                  },
                },
                null,
                2
              ),
            },
          ],
        };
      }

      if (!status.ready && engineType === "kokoro") {
        if (status.error) {
          throw new Error(status.error);
        }
        this.startBackgroundInitialization();
        const userConfig = loadUserConfig();
        const quietStatus = getQuietModeStatus(userConfig);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  success: true,
                  status: "initializing",
                  message: "Kokoro TTS initialization started in background",
                  timestamp: new Date().toISOString(),
                  engine: engineType,
                  service: {
                    name: status.engineName,
                    version: status.version,
                    capabilities: status.capabilities,
                    ready: false,
                    initializing: true,
                  },
                  playback: {
                    quietMode: quietStatus.active,
                    ...(quietStatus.reason && { quietReason: quietStatus.reason }),
                    ...(quietStatus.quietUntil && {
                      quietUntil: quietStatus.quietUntil,
                    }),
                    configuredVolume: userConfig.volume ?? null,
                    configFile: getUserConfigPath(),
                  },
                },
                null,
                2
              ),
            },
          ],
        };
      }

      // Probe readiness (fast for Chatterbox, cached when already ready)
      await this.ttsService.ensureReady();
      status = await this.ttsService.getStatus();
      const userConfig = loadUserConfig();
      const quietStatus = getQuietModeStatus(userConfig);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: true,
                status: status.ready ? "operational" : "error",
                message: status.ready
                  ? "TTS service is ready and operational"
                  : status.error || "TTS service is not ready",
                timestamp: new Date().toISOString(),
                engine: engineType,
                service: {
                  name: status.engineName,
                  version: status.version,
                  capabilities: status.capabilities,
                  ready: status.ready,
                },
                playback: {
                  quietMode: quietStatus.active,
                  ...(quietStatus.reason && { quietReason: quietStatus.reason }),
                  ...(quietStatus.quietUntil && {
                    quietUntil: quietStatus.quietUntil,
                  }),
                  configuredVolume: userConfig.volume ?? null,
                  configFile: getUserConfigPath(),
                },
              },
              null,
              2
            ),
          },
        ],
        ...(status.ready ? {} : { isError: true }),
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: false,
                status: "error",
                message: "TTS service is not ready",
                error: error instanceof Error ? error.message : "Unknown error",
                timestamp: new Date().toISOString(),
                engine: engineType,
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      };
    }
  }

  /**
   * Safely delete an audio file if requested.
   * Only deletes regular, non-symlink files canonically contained inside the
   * owned audio root AND owned by this service process.
   */
  private deleteAudioFileIfRequested(
    filePath: string,
    deleteAfterPlay: boolean,
    originalFileName: string
  ): { deleted: boolean; deleteMessage?: string } {
    if (deleteAfterPlay !== true) {
      return { deleted: false };
    }

    try {
      if (!fs.existsSync(filePath)) {
        untrackOwnedAudioFile(filePath);
        logger.info(`File "${originalFileName}" already deleted or not found`);
        return {
          deleted: false,
          deleteMessage: "File already deleted or not found",
        };
      }

      const engineType = this.ttsService.getEngineType();
      let canonicalPath: string;
      try {
        ({ canonicalPath } = validateContainedAudioPath(filePath, engineType));
      } catch {
        logger.warn(
          `Deletion skipped: File "${filePath}" failed canonical containment check`
        );
        return {
          deleted: false,
          deleteMessage: "Deletion skipped: File outside temp directory",
        };
      }

      if (!isOwnedAudioFile(canonicalPath)) {
        logger.warn(
          `Deletion skipped: File "${originalFileName}" is not owned by this service`
        );
        return {
          deleted: false,
          deleteMessage:
            "Deletion skipped: File is not owned by this service",
        };
      }

      fs.unlinkSync(canonicalPath);
      untrackOwnedAudioFile(canonicalPath);
      logger.info(`Successfully deleted audio file: ${originalFileName}`);
      return {
        deleted: true,
        deleteMessage: `Successfully deleted audio file: ${originalFileName}`,
      };
    } catch (error) {
      const errorMessage = `Failed to delete audio file "${originalFileName}": ${
        error instanceof Error ? error.message : String(error)
      }`;
      logger.error(errorMessage);
      return {
        deleted: false,
        deleteMessage: errorMessage,
      };
    }
  }

  /**
   * Check if macOS system is muted
   * @returns true if muted, false if not muted, null if check failed
   */
  private async checkMacOSMuteState(): Promise<boolean | null> {
    if (process.platform !== "darwin") {
      return null;
    }

    try {
      const { spawn } = require("child_process");
      return new Promise((resolve) => {
        const osascript = spawn("osascript", [
          "-e",
          "output muted of (get volume settings)",
        ]);
        let output = "";
        let settled = false;
        const finish = (value: boolean | null) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(value);
        };

        const timer = setTimeout(() => {
          logger.warn("macOS mute check timed out, assuming not muted");
          if (typeof osascript.kill === "function") {
            osascript.kill();
          }
          finish(null);
        }, 2000);

        if (osascript.stdout) {
          osascript.stdout.on("data", (data: Buffer) => {
            output += data.toString();
          });
        }

        osascript.on("close", (code: number) => {
          if (code === 0) {
            const trimmed = output.trim().toLowerCase();
            finish(trimmed === "true");
          } else {
            logger.warn(
              "Failed to check macOS mute state, assuming not muted"
            );
            finish(null);
          }
        });

        osascript.on("error", (err: Error) => {
          logger.warn(
            `Error checking macOS mute state: ${err.message}, assuming not muted`
          );
          finish(null);
        });
      });
    } catch (error) {
      logger.warn(
        `Exception checking macOS mute state: ${
          error instanceof Error ? error.message : String(error)
        }, assuming not muted`
      );
      return null;
    }
  }

  private async probeExecutable(
    command: string,
    probeArgs: string[]
  ): Promise<boolean> {
    const { spawn } = require("child_process");
    return new Promise((resolve) => {
      try {
        const proc = spawn(command, probeArgs, { stdio: "ignore" });
        proc.on("close", (code: number | null) => resolve(code === 0));
        proc.on("error", () => resolve(false));
      } catch {
        resolve(false);
      }
    });
  }

  /**
   * Play an audio file using the system's default audio player
   */
  async playAudio(params: {
    audioFile: string;
    volume?: number;
    deleteAfterPlay?: boolean;
  }): Promise<{
    content: Array<{
      type: "text";
      text: string;
    }>;
    isError?: boolean;
  }> {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return createErrorResponse(
        "Invalid input",
        "Arguments must be a JSON object"
      );
    }

    const {
      audioFile: rawAudioFile,
      volume: rawVolume,
      deleteAfterPlay: rawDeleteAfterPlay,
    } = params;

    if (
      rawDeleteAfterPlay !== undefined &&
      typeof rawDeleteAfterPlay !== "boolean"
    ) {
      return createErrorResponse(
        "Invalid input",
        `deleteAfterPlay must be a boolean. Provided type: ${typeof rawDeleteAfterPlay}`
      );
    }
    const deleteAfterPlay = rawDeleteAfterPlay ?? true;

    if (
      !rawAudioFile ||
      typeof rawAudioFile !== "string" ||
      rawAudioFile.trim().length === 0
    ) {
      return createErrorResponse(
        "Invalid input",
        "Audio file path is required and cannot be empty"
      );
    }

    const userConfig = loadUserConfig();

    // Priority: explicit tool arg > user config > env var > default (50)
    let volume: number;
    if (rawVolume !== undefined) {
      if (
        typeof rawVolume !== "number" ||
        !Number.isInteger(rawVolume) ||
        rawVolume < 0 ||
        rawVolume > 100
      ) {
        return createErrorResponse(
          "Invalid Volume",
          `Volume must be an integer between 0 and 100. Provided: ${rawVolume}`
        );
      }
      volume = rawVolume;
    } else if (
      typeof userConfig.volume === "number" &&
      Number.isInteger(userConfig.volume) &&
      userConfig.volume >= 0 &&
      userConfig.volume <= 100
    ) {
      volume = userConfig.volume;
    } else {
      const envVolume = process.env.CHATTERBOX_PLAYBACK_VOLUME;
      if (envVolume) {
        const parsedVolume = parseInt(envVolume, 10);
        if (isNaN(parsedVolume) || parsedVolume < 0 || parsedVolume > 100) {
          logger.warn(
            `Invalid CHATTERBOX_PLAYBACK_VOLUME: ${envVolume}. Using default volume 50.`
          );
          volume = 50;
        } else {
          volume = parsedVolume;
        }
      } else {
        volume = 50;
      }
    }

    // Validate extension before filesystem checks
    const ext = path.extname(rawAudioFile).toLowerCase();
    if (![".wav", ".mp3"].includes(ext)) {
      return createErrorResponse(
        "Unsupported Format",
        `Unsupported audio format: "${ext}". Supported: .wav, .mp3. File: "${rawAudioFile}"`
      );
    }

    // Canonical containment check (rejects symlinks & escapes outside private owned audio root)
    const engineType = this.ttsService.getEngineType();
    let canonicalPathToPlay: string;
    let allowedRootDir: string;
    try {
      const validated = validateContainedAudioPath(rawAudioFile, engineType);
      canonicalPathToPlay = validated.canonicalPath;
      allowedRootDir = validated.rootDir;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message.includes("not found")) {
        return createErrorResponse("File Not Found", message);
      }
      if (message.includes("not a regular file")) {
        return createErrorResponse("Not a File", message);
      }
      return createErrorResponse(
        "Access Denied",
        "Audio file must be a regular file inside the application's temporary directory for playback.",
        {
          reason: message,
          requestedFile: rawAudioFile,
        }
      );
    }

    // Check Quiet Mode / temporary snooze and macOS mute state before playback
    const quietStatus = getQuietModeStatus(userConfig);
    const isMuted = quietStatus.active
      ? false
      : await this.checkMacOSMuteState();

    if (quietStatus.active || isMuted === true) {
      const skipReason = quietStatus.active
        ? quietStatus.reason || "Quiet Mode is enabled"
        : "macOS system is muted";
      logger.info(
        `Skipping audio playback: ${skipReason}. File: ${rawAudioFile}`
      );
      const deletionResult = this.deleteAudioFileIfRequested(
        canonicalPathToPlay,
        deleteAfterPlay,
        rawAudioFile
      );
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: true,
                skipped: true,
                message: `Audio playback skipped: ${skipReason}`,
                audioFile: rawAudioFile,
                volume,
                platform: process.platform,
                muted: isMuted === true,
                quietMode: quietStatus.active,
                ...(quietStatus.quietUntil && {
                  quietUntil: quietStatus.quietUntil,
                }),
                timestamp: new Date().toISOString(),
                fileDeleted: deletionResult.deleted,
                ...(deletionResult.deleteMessage && {
                  deleteMessage: deletionResult.deleteMessage,
                }),
              },
              null,
              2
            ),
          },
        ],
      };
    }

    // Effective volume 0: complete silently without spawning any audio player
    // (guarantees Linux aplay/mpg123 never produce audible sound at volume 0).
    if (volume === 0) {
      logger.info(`Effective volume is 0; skipping audible playback for ${rawAudioFile}`);
      const deletionResult = this.deleteAudioFileIfRequested(
        canonicalPathToPlay,
        deleteAfterPlay,
        rawAudioFile
      );
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: true,
                silent: true,
                message: `Audio playback completed silently (volume 0): ${rawAudioFile}`,
                audioFile: rawAudioFile,
                volume: 0,
                volumeApplied: true,
                platform: process.platform,
                timestamp: new Date().toISOString(),
                fileDeleted: deletionResult.deleted,
                ...(deletionResult.deleteMessage && {
                  deleteMessage: deletionResult.deleteMessage,
                }),
              },
              null,
              2
            ),
          },
        ],
      };
    }

    try {
      const { spawn } = require("child_process");
      let command: string;
      let args: string[];
      let spawnEnv: NodeJS.ProcessEnv | undefined;
      let volumeApplied = true;

      const fileArg = canonicalPathToPlay;
      const hasFFPlay = await this.probeExecutable("ffplay", ["-version"]);

      if (hasFFPlay) {
        command = "ffplay";
        args = [
          "-volume",
          volume.toString(),
          "-nodisp",
          "-autoexit",
          fileArg,
        ];
      } else if (process.platform === "darwin") {
        command = "afplay";
        const volumeFloat = volume / 100;
        args = ["-v", volumeFloat.toString(), fileArg];
      } else if (process.platform === "win32") {
        command = "powershell";
        const volumeFloat = volume / 100;
        args = [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          WINDOWS_POWERSHELL_PLAY_SCRIPT,
        ];
        spawnEnv = {
          ...process.env,
          LOCAL_VOICE_PLAY_FILE: fileArg,
          LOCAL_VOICE_PLAY_VOLUME: volumeFloat.toString(),
        };
      } else {
        // Linux fallback
        if (ext === ".mp3") {
          command = "mpg123";
          // Use hardware-independent software sample scaling (-f, 32768 = 100%)
          const scaleFactor = Math.max(1, Math.round((volume / 100) * 32768));
          args = ["-q", "-f", String(scaleFactor), fileArg];
        } else {
          // Prefer volume-capable PulseAudio / PipeWire players before falling back to aplay
          if (await this.probeExecutable("paplay", ["--version"])) {
            command = "paplay";
            const paVolume = Math.round((volume / 100) * 65536);
            args = [`--volume=${paVolume}`, fileArg];
          } else if (await this.probeExecutable("pw-play", ["--version"])) {
            command = "pw-play";
            const pwVolume = (volume / 100).toFixed(2);
            args = [`--volume=${pwVolume}`, fileArg];
          } else {
            command = "aplay";
            args = ["-q", fileArg];
            volumeApplied = volume === 100;
            if (!volumeApplied) {
              logger.warn(
                `Volume control not available for aplay. Playing at system volume. Requested volume: ${volume}%`
              );
            }
          }
        }
      }

      const playbackTimeoutMs = estimatePlaybackTimeoutMs(canonicalPathToPlay);

      return new Promise((resolve) => {
        let settled = false;
        let timedOut = false;
        let postKillFallbackTimer: NodeJS.Timeout | undefined;

        logger.info(
          `Executing playback: ${command} (timeoutMs=${playbackTimeoutMs}, root=${allowedRootDir})`
        );
        const player: ChildProcess = spawnEnv
          ? spawn(command, args, { env: spawnEnv })
          : spawn(command, args);
        this.activePlayers.add(player);

        const settleOnce = (result: {
          content: Array<{ type: "text"; text: string }>;
          isError?: boolean;
        }) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timeoutId);
          if (postKillFallbackTimer) {
            clearTimeout(postKillFallbackTimer);
          }
          this.activePlayers.delete(player);
          resolve(result);
        };

        const timeoutId = setTimeout(() => {
          if (settled) {
            return;
          }
          timedOut = true;
          try {
            player.kill("SIGTERM");
          } catch {
            // Ignore
          }
          // Wait briefly for player close before deleting the file and resolving
          postKillFallbackTimer = setTimeout(() => {
            try {
              player.kill("SIGKILL");
            } catch {
              // Ignore
            }
            const deletionResult = this.deleteAudioFileIfRequested(
              canonicalPathToPlay,
              deleteAfterPlay,
              rawAudioFile
            );
            settleOnce(
              createErrorResponse(
                "Playback Timeout",
                `Audio playback timed out after ${Math.round(
                  playbackTimeoutMs / 1000
                )} seconds`,
                deletionResult.deleted
                  ? {
                      fileDeleted: true,
                      deleteMessage: deletionResult.deleteMessage,
                    }
                  : undefined
              )
            );
          }, 2000);
          if (typeof postKillFallbackTimer.unref === "function") {
            postKillFallbackTimer.unref();
          }
        }, playbackTimeoutMs);

        let stderrOutput = "";
        if (player.stderr) {
          player.stderr.on("data", (data: Buffer | string) => {
            stderrOutput += data.toString();
          });
        }

        player.on("close", (code: number | null) => {
          if (settled) {
            return;
          }
          const deletionResult = this.deleteAudioFileIfRequested(
            canonicalPathToPlay,
            deleteAfterPlay,
            rawAudioFile
          );

          if (timedOut) {
            settleOnce(
              createErrorResponse(
                "Playback Timeout",
                `Audio playback timed out after ${Math.round(
                  playbackTimeoutMs / 1000
                )} seconds`,
                deletionResult.deleted
                  ? {
                      fileDeleted: true,
                      deleteMessage: deletionResult.deleteMessage,
                    }
                  : undefined
              )
            );
            return;
          }

          if (code === 0) {
            settleOnce({
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify(
                    {
                      success: true,
                      message: `Successfully played audio file: ${rawAudioFile}`,
                      audioFile: rawAudioFile,
                      volume,
                      volumeApplied,
                      platform: process.platform,
                      command:
                        command === "powershell"
                          ? "powershell (MediaPlayer)"
                          : `${command} ${args.join(" ")}`,
                      timestamp: new Date().toISOString(),
                      fileDeleted: deletionResult.deleted,
                      ...(deletionResult.deleteMessage && {
                        deleteMessage: deletionResult.deleteMessage,
                      }),
                    },
                    null,
                    2
                  ),
                },
              ],
            });
          } else {
            logger.error(
              `Playback failed for "${fileArg}". Command: ${command}. Exit code: ${code}. Stderr: ${stderrOutput}`
            );
            settleOnce(
              createErrorResponse(
                "Playback Failed",
                `Audio playback command failed with exit code: ${code}. File: "${rawAudioFile}". Stderr: ${stderrOutput.substring(
                  0,
                  200
                )}`,
                deletionResult.deleted
                  ? {
                      fileDeleted: true,
                      deleteMessage: deletionResult.deleteMessage,
                    }
                  : undefined
              )
            );
          }
        });

        player.on("error", (err: Error) => {
          if (settled) {
            return;
          }
          logger.error(
            `Failed to start playback for "${fileArg}". Command: ${command}. Error: ${err.message}`
          );
          const deletionResult = this.deleteAudioFileIfRequested(
            canonicalPathToPlay,
            deleteAfterPlay,
            rawAudioFile
          );
          settleOnce(
            createErrorResponse(
              "Command Execution Failed",
              `Failed to start audio player "${command}". Error: ${err.message}. Is the player installed and in PATH?`,
              deletionResult.deleted
                ? {
                    fileDeleted: true,
                    deleteMessage: deletionResult.deleteMessage,
                  }
                : undefined
            )
          );
        });
      });
    } catch (error) {
      logger.error("Audio playback error:", error);
      return createErrorResponse(
        "Playback error",
        error instanceof Error ? error.message : "Unknown error"
      );
    }
  }
}

// Strict runtime validation schemas executed before any tool side effects
const SynthesizeTextArgsSchema = z.object({
  text: z.string().min(1, "Text cannot be empty"),
  referenceAudio: z.string().optional(),
  speed: z.number().min(0.5).max(2.0).optional(),
  language: z.string().min(1).optional(),
  voice: z.string().min(1).optional(),
  model_path: z.string().optional(),
  voices_path: z.string().optional(),
});

const PlayAudioArgsSchema = z.object({
  audioFile: z.string().min(1, "Audio file path cannot be empty"),
  volume: z.number().int().min(0).max(100).optional(),
  deleteAfterPlay: z.boolean().optional(),
});

const TTSStatusArgsSchema = z.object({}).passthrough();

/**
 * Execute tool and handle errors.
 * - Validates tool arguments with Zod BEFORE any side effects.
 * - Throws an SDK `McpError(ErrorCode.InvalidParams)` for unknown tool names so
 *   the MCP protocol layer returns a standard JSON-RPC protocol error.
 */
export async function executeToolAndHandleErrors(
  toolName: string,
  args: any,
  ttsTools: TTSTools
): Promise<any> {
  try {
    const safeArgs = args ?? {};
    switch (toolName) {
      case "synthesize_text": {
        const parsed = SynthesizeTextArgsSchema.safeParse(safeArgs);
        if (!parsed.success) {
          const issues = parsed.error.issues
            .map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`)
            .join("; ");
          return createErrorResponse("Invalid Arguments", issues);
        }
        return await ttsTools.synthesizeText(parsed.data);
      }
      case "play_audio": {
        const parsed = PlayAudioArgsSchema.safeParse(safeArgs);
        if (!parsed.success) {
          const issues = parsed.error.issues
            .map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`)
            .join("; ");
          return createErrorResponse("Invalid Arguments", issues);
        }
        return await ttsTools.playAudio(parsed.data);
      }
      case "tts_status": {
        const parsed = TTSStatusArgsSchema.safeParse(safeArgs);
        if (!parsed.success) {
          const issues = parsed.error.issues
            .map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`)
            .join("; ");
          return createErrorResponse("Invalid Arguments", issues);
        }
        return await ttsTools.getStatus();
      }
      default:
        throw new McpError(
          ErrorCode.InvalidParams,
          `Unknown tool: ${toolName}`
        );
    }
  } catch (error) {
    // Allow MCP protocol errors (such as unknown tool) to reach the SDK handler
    if (error instanceof McpError) {
      throw error;
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error: "Tool execution failed",
              message: error instanceof Error ? error.message : "Unknown error",
              tool: toolName,
              timestamp: new Date().toISOString(),
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
}

// Tool type definition
export interface Tool {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, any>;
    required?: string[];
  };
}

const synthesizeTextTool: Tool = {
  name: "synthesize_text",
  description:
    "Convert text to speech using the configured TTS engine (Chatterbox Turbo or Kokoro). For Chatterbox Turbo, use paralinguistic tags directly in text for expressive speech: [laugh], [sigh], [cough], [chuckle], [gasp], [groan], [clear throat], [sniff], [shush]. Supports voice cloning via reference audio.",
  inputSchema: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description:
          "The text to convert to speech. Must be non-empty and under the character limit. For Chatterbox Turbo, you can include paralinguistic tags like [laugh], [sigh], [cough] for expressive speech.",
      },
      referenceAudio: {
        type: "string",
        description:
          "Optional path to a local reference audio file for voice cloning (Chatterbox only).",
      },
      speed: {
        type: "number",
        description:
          "Speech speed (0.5 to 2.0, default: 1.0, Kokoro only).",
        minimum: 0.5,
        maximum: 2.0,
      },
      language: {
        type: "string",
        description:
          "Language code (e.g., 'en-us', 'en-gb', 'fr-fr', 'ja', 'cmn', default: 'en-us', Kokoro only).",
      },
      voice: {
        type: "string",
        description:
          "Voice name (e.g., 'af_sarah', 'am_adam', 'bf_emma', 'jf_alpha', default: 'af_sarah', Kokoro only). Can also blend voices using 'voice1:weight,voice2:weight' format.",
      },
    },
    required: ["text"],
  },
};

const playAudioTool: Tool = {
  name: "play_audio",
  description:
    "Play an audio file using the system's default audio player with optional volume control and file cleanup. Supports WAV and MP3 formats. Files must be in the temporary directory for security. Playback is automatically skipped if Quiet Mode is enabled (via tray app / ~/.local-voice-mcp/config.json) or if macOS system audio is muted.",
  inputSchema: {
    type: "object",
    properties: {
      audioFile: {
        type: "string",
        description:
          "Path to the audio file to play. Must be a .wav or .mp3 file in the temporary directory.",
      },
      volume: {
        type: "number",
        description:
          "Playback volume as a percentage (0-100). If not specified, uses volume from ~/.local-voice-mcp/config.json, then CHATTERBOX_PLAYBACK_VOLUME environment variable, or default of 50.",
        minimum: 0,
        maximum: 100,
      },
      deleteAfterPlay: {
        type: "boolean",
        description:
          "Whether to delete the audio file after playback completes (success or failure). Default: true. Set to false to keep the file after playback.",
      },
    },
    required: ["audioFile"],
  },
};

const ttsStatusTool: Tool = {
  name: "tts_status",
  description:
    "Get the current status of the TTS service, including operational state and capabilities.",
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
  },
};

export const ALL_TOOLS: Tool[] = [
  synthesizeTextTool,
  playAudioTool,
  ttsStatusTool,
];

// Schema definitions for validation (kept for backwards compatibility)
export const TTSToolSchemas = {
  synthesizeText: {
    text: z.string().min(1, "Text cannot be empty"),
    referenceAudio: z.string().optional(),
  },
  playAudio: {
    audioFile: z.string().min(1, "Audio file path cannot be empty"),
    volume: z.number().min(0).max(100).optional(),
    deleteAfterPlay: z.boolean().optional(),
  },
  getStatus: {},
};
