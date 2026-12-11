export class SynthesisBusyError extends Error {
  readonly code = "SYNTHESIS_BUSY";
  readonly statusCode = 429;

  constructor(message: string = "TTS service is busy; too many concurrent synthesis requests.") {
    super(message);
    this.name = "SynthesisBusyError";
  }
}

export class SynthesisAbortedError extends Error {
  readonly code = "SYNTHESIS_ABORTED";

  constructor(message: string = "TTS synthesis was cancelled.") {
    super(message);
    this.name = "SynthesisAbortedError";
  }
}

interface QueueEntry {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanupAbort?: () => void;
}

/**
 * Bounded concurrency semaphore with wait-queue cap and AbortSignal support.
 * Prevents unbounded Python worker spawns from exhausting RAM/GPU memory.
 */
export class SynthesisQueue {
  private activeCount = 0;
  private waitQueue: QueueEntry[] = [];
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;

  constructor(maxConcurrent?: number, maxQueued?: number) {
    const envConcurrent = parseInt(
      process.env.MAX_CONCURRENT_SYNTHESIS || "",
      10
    );
    const envQueued = parseInt(process.env.MAX_QUEUED_SYNTHESIS || "", 10);

    this.maxConcurrent =
      maxConcurrent !== undefined && maxConcurrent > 0
        ? maxConcurrent
        : Number.isInteger(envConcurrent) && envConcurrent > 0
          ? envConcurrent
          : 2;

    this.maxQueued =
      maxQueued !== undefined && maxQueued >= 0
        ? maxQueued
        : Number.isInteger(envQueued) && envQueued >= 0
          ? envQueued
          : 8;
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  getQueuedCount(): number {
    return this.waitQueue.length;
  }

  getLimits(): { maxConcurrent: number; maxQueued: number } {
    return {
      maxConcurrent: this.maxConcurrent,
      maxQueued: this.maxQueued,
    };
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new SynthesisAbortedError();
    }

    await this.acquire(signal);
    try {
      if (signal?.aborted) {
        throw new SynthesisAbortedError();
      }
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
      return Promise.resolve();
    }

    if (this.waitQueue.length >= this.maxQueued) {
      return Promise.reject(
        new SynthesisBusyError(
          `TTS synthesis queue is full (active=${this.activeCount}/${this.maxConcurrent}, queued=${this.waitQueue.length}/${this.maxQueued}). Please retry shortly.`
        )
      );
    }

    return new Promise<void>((resolve, reject) => {
      const entry: QueueEntry = { resolve, reject };

      if (signal) {
        const onAbort = () => {
          const idx = this.waitQueue.indexOf(entry);
          if (idx !== -1) {
            this.waitQueue.splice(idx, 1);
          }
          reject(new SynthesisAbortedError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanupAbort = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }

      this.waitQueue.push(entry);
    });
  }

  private release(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    while (this.waitQueue.length > 0 && this.activeCount < this.maxConcurrent) {
      const next = this.waitQueue.shift()!;
      next.cleanupAbort?.();
      this.activeCount += 1;
      next.resolve();
    }
  }

  /**
   * Reject all queued entries (used during graceful server shutdown).
   */
  drain(reason: string = "TTS service is shutting down"): void {
    while (this.waitQueue.length > 0) {
      const entry = this.waitQueue.shift()!;
      entry.cleanupAbort?.();
      entry.reject(new SynthesisAbortedError(reason));
    }
  }
}
