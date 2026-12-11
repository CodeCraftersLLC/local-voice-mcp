import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import { logger } from "./logger";
import { untrackOwnedAudioFile } from "./audio-root";
import { SynthesisAbortedError } from "./synthesis-queue";

export interface RunSynthesisProcessOptions {
  engineName: string;
  pythonPath: string;
  args: string[];
  stdinText: string;
  outputFile: string;
  activeChildren: Set<ChildProcess>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export function getSynthesisTimeoutMs(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override;
  }
  const envVal = parseInt(process.env.TTS_TIMEOUT_MS || "", 10);
  if (Number.isInteger(envVal) && envVal > 0) {
    return envVal;
  }
  return 120_000;
}

function cleanupPartialFile(outputFile: string): void {
  untrackOwnedAudioFile(outputFile);
  try {
    if (fs.existsSync(outputFile)) {
      fs.unlinkSync(outputFile);
    }
  } catch {
    // Best-effort cleanup of partial output
  }
}

export function terminateChildProcess(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(giveUpTimer);
      resolve();
    };

    child.once("close", finish);
    child.once("error", finish);

    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }

    const killTimer = setTimeout(() => {
      if (!settled && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          finish();
        }
      }
    }, 3000);
    if (typeof killTimer.unref === "function") {
      killTimer.unref();
    }

    const giveUpTimer = setTimeout(finish, 6000);
    if (typeof giveUpTimer.unref === "function") {
      giveUpTimer.unref();
    }
  });
}

export async function runSynthesisProcess(
  opts: RunSynthesisProcessOptions
): Promise<string> {
  const {
    engineName,
    pythonPath,
    args,
    stdinText,
    outputFile,
    activeChildren,
    signal,
  } = opts;

  if (signal?.aborted) {
    cleanupPartialFile(outputFile);
    throw new SynthesisAbortedError();
  }

  const timeoutMs = getSynthesisTimeoutMs(opts.timeoutMs);
  const startTime = Date.now();

  logger.log(
    `[${engineName}] Starting synthesis worker (chars=${stdinText.length}, timeoutMs=${timeoutMs})`
  );

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let killEscalationTimer: NodeJS.Timeout | undefined;
    let stderrData = "";

    const childProcess = spawn(pythonPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    activeChildren.add(childProcess);

    const requestKill = () => {
      if (childProcess.exitCode !== null || childProcess.signalCode !== null) {
        return;
      }
      try {
        childProcess.kill("SIGTERM");
      } catch {
        return;
      }
      killEscalationTimer = setTimeout(() => {
        if (childProcess.exitCode === null && childProcess.signalCode === null) {
          try {
            childProcess.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }
      }, 3000);
      if (typeof killEscalationTimer.unref === "function") {
        killEscalationTimer.unref();
      }
    };

    const onAbort = () => {
      aborted = true;
      logger.warn(`[${engineName}] Synthesis cancelled by caller; stopping worker`);
      requestKill();
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      logger.error(
        `[${engineName}] Synthesis timed out after ${timeoutMs}ms; stopping worker`
      );
      requestKill();
    }, timeoutMs);
    if (typeof deadlineTimer.unref === "function") {
      deadlineTimer.unref();
    }

    const cleanupListeners = () => {
      clearTimeout(deadlineTimer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      activeChildren.delete(childProcess);
    };

    const finishSuccess = (file: string) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      resolve(file);
    };

    const finishError = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      // Remove partial output only AFTER the worker has closed or failed to spawn
      cleanupPartialFile(outputFile);
      reject(err);
    };

    if (childProcess.stderr) {
      childProcess.stderr.on("data", (data: Buffer | string) => {
        const chunk = data.toString();
        if (stderrData.length < 8192) {
          stderrData += chunk;
        }
      });
    }

    if (childProcess.stdout) {
      childProcess.stdout.on("data", () => {
        // Drain stdout to avoid backpressure stalls without logging sensitive data
      });
    }

    if (childProcess.stdin) {
      childProcess.stdin.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code !== "EPIPE") {
          logger.warn(`[${engineName}] Worker stdin error: ${err.message}`);
        }
      });
      try {
        childProcess.stdin.end(stdinText, "utf-8");
      } catch {
        // Handled by error/close events
      }
    }

    childProcess.on("error", (error: Error) => {
      logger.error(`[${engineName}] Worker spawn error: ${error.message}`);
      finishError(error);
    });

    childProcess.on("close", (code: number | null, closeSignal: NodeJS.Signals | null) => {
      const duration = Date.now() - startTime;

      if (aborted) {
        finishError(new SynthesisAbortedError());
        return;
      }

      if (timedOut) {
        finishError(
          new Error(
            `${engineName} synthesis timed out after ${Math.round(timeoutMs / 1000)}s`
          )
        );
        return;
      }

      let hasOutput = false;
      try {
        if (fs.existsSync(outputFile)) {
          if (typeof fs.statSync === "function") {
            const stat = fs.statSync(outputFile);
            hasOutput = Boolean(stat && (stat.size === undefined || stat.size > 0));
          } else {
            hasOutput = true;
          }
        }
      } catch {
        hasOutput = false;
      }

      if (code === 0 && hasOutput) {
        logger.log(
          `[${engineName}] Synthesis completed successfully (chars=${stdinText.length}, durationMs=${duration})`
        );
        finishSuccess(outputFile);
        return;
      }

      logger.error(
        `[${engineName}] Synthesis failed (code=${code}, signal=${closeSignal}, durationMs=${duration}, hasOutput=${hasOutput})`
      );
      if (stderrData.trim()) {
        logger.error(
          `[${engineName}] Worker stderr (truncated): ${stderrData.trim().slice(0, 500)}`
        );
      }
      finishError(
        new Error(
          engineName === "kokoro"
            ? "Kokoro synthesis failed"
            : "TTS synthesis failed"
        )
      );
    });
  });
}
