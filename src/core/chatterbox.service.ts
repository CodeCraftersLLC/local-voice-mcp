import { ChatterboxEngine } from "./chatterbox.engine";
import { SynthesisExecutionOptions, TTSOptions } from "./tts-engine.interface";

/**
 * Legacy compatibility wrapper delegating directly to the production
 * ChatterboxEngine implementation so there is only a single source of truth.
 */
export class ChatterboxService {
  private readonly engine: ChatterboxEngine;

  constructor() {
    this.engine = new ChatterboxEngine();
  }

  public getBundledReferenceAudioPath(): string {
    return this.engine.getBundledReferenceAudioPath();
  }

  async ensureReady(): Promise<void> {
    return this.engine.ensureReady();
  }

  public sanitizeArg(val: unknown, allowEmpty: boolean = false): string {
    return this.engine.sanitizeArg(val, allowEmpty);
  }

  public sanitizeText(val: unknown): string {
    return this.engine.sanitizeText(val);
  }

  public validateAudioPath(filePath: string): string {
    return this.engine.validateAudioPath(filePath);
  }

  public validateReferenceAudioPath(
    filePath: string,
    isOperatorConfigured: boolean = false
  ): string {
    return this.engine.validateReferenceAudioPath(
      filePath,
      isOperatorConfigured
    );
  }

  async synthesize(
    text: string,
    options: TTSOptions = {},
    execOptions?: SynthesisExecutionOptions
  ): Promise<string> {
    return this.engine.synthesize(text, options, execOptions);
  }

  async shutdown(): Promise<void> {
    return this.engine.shutdown();
  }
}
