/**
 * TTS Service Factory
 *
 * Provides a centralized service for TTS operations that automatically
 * selects and manages the appropriate TTS engine based on configuration,
 * bounds synthesis concurrency, and coordinates graceful shutdown.
 */

import {
  ITTSEngine,
  SynthesisExecutionOptions,
  TTSOptions,
  TTSEngineStatus,
} from "./tts-engine.interface";
import { ChatterboxEngine } from "./chatterbox.engine";
import { KokoroEngine } from "./kokoro.engine";
import { logger } from "../utils/logger";
import { SynthesisQueue } from "../utils/synthesis-queue";

export type TTSEngineType = "chatterbox" | "kokoro";

export class TTSService {
  private engine: ITTSEngine;
  private engineType: TTSEngineType;
  private readyPromise: Promise<void> | null = null;
  private initializing: boolean = false;
  private lastInitError?: string;
  private readonly queue: SynthesisQueue;

  constructor(options?: {
    engine?: ITTSEngine;
    engineType?: TTSEngineType;
    maxConcurrent?: number;
    maxQueued?: number;
  }) {
    this.queue = new SynthesisQueue(options?.maxConcurrent, options?.maxQueued);

    if (options?.engine) {
      this.engine = options.engine;
      this.engineType =
        options.engineType ||
        (options.engine.engineName === "kokoro" ? "kokoro" : "chatterbox");
      logger.log(`[TTSService] Initialized with injected ${this.engineType} engine`);
      return;
    }

    const envEngine = process.env.TTS_ENGINE?.toLowerCase();
    if (envEngine === "kokoro") {
      this.engineType = "kokoro";
    } else if (envEngine && envEngine !== "chatterbox") {
      logger.warn(
        `Unknown TTS engine: ${envEngine}. Defaulting to chatterbox.`
      );
      this.engineType = "chatterbox";
    } else {
      this.engineType = "chatterbox";
    }

    switch (this.engineType) {
      case "chatterbox":
        this.engine = new ChatterboxEngine();
        break;
      case "kokoro":
        this.engine = new KokoroEngine();
        break;
      default:
        logger.error(`Invalid engine type: ${this.engineType}`);
        this.engineType = "chatterbox";
        this.engine = new ChatterboxEngine();
    }

    logger.log(`[TTSService] Initialized with ${this.engineType} engine`);
  }

  /**
   * Ensure the selected engine is ready for use.
   * Multiple concurrent callers share the same in-flight initialization promise.
   */
  async ensureReady(): Promise<void> {
    if (!this.readyPromise) {
      this.initializing = true;
      this.lastInitError = undefined;
      this.readyPromise = this.engine
        .ensureReady()
        .then(() => {
          this.initializing = false;
          this.lastInitError = undefined;
        })
        .catch((error) => {
          this.initializing = false;
          this.lastInitError =
            error instanceof Error ? error.message : String(error);
          // Clear cached promise on failure so retry is possible
          this.readyPromise = null;
          throw error;
        });
    }
    return this.readyPromise;
  }

  /**
   * Kick off engine initialization in the background without blocking startup
   * (used by MCP stdio server so the protocol handshake completes immediately).
   */
  startBackgroundInitialization(): void {
    this.ensureReady().catch((error) => {
      logger.warn(
        `[TTSService] Background initialization failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    });
  }

  /**
   * Synthesize text using the selected engine under bounded concurrency.
   */
  async synthesize(
    text: string,
    options: TTSOptions = {},
    execOptions?: SynthesisExecutionOptions
  ): Promise<string> {
    // Validate options before acquiring a concurrency slot
    this.engine.validateOptions(options);

    return this.queue.run(async () => {
      await this.ensureReady();
      return this.engine.synthesize(text, options, execOptions);
    }, execOptions?.signal);
  }

  /**
   * Get status of the current engine without blocking on a cold download/setup.
   */
  async getStatus(): Promise<TTSEngineStatus> {
    const status = await this.engine.getStatus();
    return {
      ...status,
      initializing: this.initializing || Boolean(status.initializing),
      ...(this.lastInitError && !status.error && { error: this.lastInitError }),
    };
  }

  /**
   * Cleanup queued jobs and active child processes when shutting down.
   */
  async shutdown(): Promise<void> {
    this.queue.drain("TTS service is shutting down");
    this.readyPromise = null;
    this.initializing = false;
    await this.engine.shutdown();
  }

  getEngineType(): TTSEngineType {
    return this.engineType;
  }

  getEngineName(): string {
    return this.engine.engineName;
  }

  getQueueStats(): {
    active: number;
    queued: number;
    maxConcurrent: number;
    maxQueued: number;
  } {
    const limits = this.queue.getLimits();
    return {
      active: this.queue.getActiveCount(),
      queued: this.queue.getQueuedCount(),
      ...limits,
    };
  }
}
