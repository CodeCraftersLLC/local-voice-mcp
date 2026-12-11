import express, { Express, Request, Response, NextFunction } from "express";
import fs from "fs";
import http from "http";
import { pipeline } from "stream/promises";
import crypto from "crypto";
import { TTSService } from "./core/tts-service.factory";
import { logger } from "./utils/logger";
import {
  ensureAudioRootDir,
  untrackOwnedAudioFile,
  validateContainedAudioPath,
} from "./utils/audio-root";
import { findAvailablePort } from "./utils/port-finder";
import {
  SynthesisAbortedError,
  SynthesisBusyError,
} from "./utils/synthesis-queue";

interface TTSRequest {
  text: string;
  options?: {
    referenceAudio?: string;
    speed?: number;
    language?: string;
    voice?: string;
    model_path?: string;
    voices_path?: string;
  };
}

const DEFAULT_BIND_HOST = "127.0.0.1";

let defaultTtsService: TTSService | null = null;
let activeHttpServer: http.Server | null = null;
let activeServiceForShutdown: TTSService | null = null;

function getDefaultTtsService(): TTSService {
  if (!defaultTtsService) {
    defaultTtsService = new TTSService();
  }
  return defaultTtsService;
}

/**
 * Constant-time API key authentication middleware.
 * Mounted BEFORE JSON body parsing so unauthenticated requests never reach body-parser.
 */
const authenticate = (req: Request, res: Response, next: NextFunction) => {
  const apiKey = req.headers["x-api-key"];

  if (!apiKey) {
    res.status(401).json({ error: "API key required" });
    return;
  }

  if (Array.isArray(apiKey)) {
    res.status(400).json({ error: "Multiple API keys provided" });
    return;
  }

  const validApiKey = process.env.API_KEY;
  if (!validApiKey) {
    logger.error("API_KEY environment variable not set");
    res.status(500).json({ error: "Server configuration error" });
    return;
  }

  const apiKeyBuffer = Buffer.from(apiKey, "utf8");
  const validKeyBuffer = Buffer.from(validApiKey, "utf8");

  const maxLen = Math.max(apiKeyBuffer.length, validKeyBuffer.length);
  const a = Buffer.concat([
    apiKeyBuffer,
    Buffer.alloc(maxLen - apiKeyBuffer.length),
  ]);
  const b = Buffer.concat([
    validKeyBuffer,
    Buffer.alloc(maxLen - validKeyBuffer.length),
  ]);

  if (
    apiKeyBuffer.length !== validKeyBuffer.length ||
    !crypto.timingSafeEqual(a, b)
  ) {
    logger.warn("Invalid API key attempt (content mismatch)");
    res.status(403).json({ error: "Access denied" });
    return;
  }

  logger.log("API key validated securely");
  next();
};

export { authenticate };

/**
 * Require application/json Content-Type on POST /tts before JSON parsing.
 */
function requireJsonContentType(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const contentType = req.headers["content-type"];
  if (!contentType || !req.is("application/json")) {
    res.status(415).json({
      error: "Unsupported Media Type",
      message: "Content-Type must be application/json",
    });
    return;
  }
  next();
}

/**
 * Translate body-parser errors (malformed JSON, payload too large, encoding rejected)
 * into clean 4xx responses instead of 500 Internal Server Error.
 */
function handleBodyParserError(
  err: any,
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!err) {
    next();
    return;
  }
  const status =
    typeof err.status === "number" && err.status >= 400 && err.status < 500
      ? err.status
      : typeof err.statusCode === "number" &&
          err.statusCode >= 400 &&
          err.statusCode < 500
        ? err.statusCode
        : 400;

  if (err.type === "encoding.unsupported") {
    res.status(415).json({
      error: "Unsupported Content-Encoding",
      message: "Compressed request bodies are not supported.",
    });
    return;
  }

  if (err.type === "entity.too.large" || status === 413) {
    res.status(413).json({
      error: "Payload Too Large",
      message: "Request body exceeds the allowed size limit.",
    });
    return;
  }

  if (err instanceof SyntaxError || err.type === "entity.parse.failed") {
    res.status(400).json({
      error: "Invalid JSON",
      message: "Request body must be valid JSON.",
    });
    return;
  }

  res.status(status).json({
    error: "Invalid Request",
    message: err.message || "Malformed request body.",
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isClientValidationError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const msg = error.message;
  return (
    msg.includes("Options must be an object") ||
    msg.includes("Speed must be between") ||
    msg.includes("Language must be") ||
    msg.includes("Voice must be") ||
    msg.includes("referenceAudio must be") ||
    msg.includes("Per-request model_path") ||
    msg.includes("Text must be") ||
    msg.includes("Text cannot contain") ||
    msg.includes("Text exceeds maximum")
  );
}

async function safeRemoveCanonicalFile(filePath: string): Promise<void> {
  untrackOwnedAudioFile(filePath);
  try {
    await fs.promises.unlink(filePath);
    logger.log("Successfully deleted temp file");
  } catch (err: any) {
    if (err && err.code !== "ENOENT") {
      logger.error("Error deleting temp file:", err.message);
    }
  }
}

export function createHttpApp(service: TTSService = getDefaultTtsService()): Express {
  const app = express();
  app.disable("x-powered-by");

  const jsonParser = express.json({
    inflate: false,
    limit: "64kb",
    strict: true,
  });

  async function ttsHandler(
    req: Request<{}, {}, TTSRequest>,
    res: Response
  ): Promise<void> {
    let ownedCanonicalAudioPath: string | undefined;
    let fileHandle: fs.promises.FileHandle | undefined;
    const abortController = new AbortController();

    const onResponseClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on("close", onResponseClose);

    try {
      if (!isPlainObject(req.body)) {
        res.status(400).json({
          error: "Request body must be a JSON object.",
        });
        return;
      }

      const rawText = req.body.text;
      const rawOptions = req.body.options;

      if (typeof rawText !== "string" || rawText.includes("\0")) {
        res.status(400).json({
          error:
            "Text parameter is required and must be a non-empty string without NUL bytes.",
        });
        return;
      }

      if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
        res.status(400).json({
          error: "Options parameter must be a non-null JSON object.",
        });
        return;
      }

      const options = (rawOptions ?? {}) as NonNullable<TTSRequest["options"]>;

      // Sanitize control characters BEFORE non-empty & length validation
      const sanitizedText = rawText
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
        .trim();

      if (sanitizedText.length === 0 || sanitizedText.length > 10000) {
        res.status(400).json({
          error:
            "Text parameter is required and must be a non-empty string under 10,000 characters.",
        });
        return;
      }

      const engineType = service.getEngineType();
      const maxCharacters =
        engineType === "kokoro"
          ? parseInt(process.env.KOKORO_MAX_CHARACTERS || "5000", 10)
          : parseInt(process.env.CHATTERBOX_MAX_CHARACTERS || "2000", 10);

      if (sanitizedText.length > maxCharacters) {
        res.status(400).json({
          error: "Text too long",
          message: `Text exceeds maximum character limit of ${maxCharacters} characters for ${engineType} engine. Current length: ${sanitizedText.length}`,
          maxCharacters,
          currentLength: sanitizedText.length,
          engine: engineType,
        });
        return;
      }

      // Ensure private owned root exists before synthesis
      ensureAudioRootDir(engineType);

      const generatedPath = await service.synthesize(sanitizedText, options, {
        signal: abortController.signal,
      });

      if (!generatedPath) {
        throw new Error("Synthesis returned no audio file path");
      }

      // Validate canonical containment (no symlinks, strictly inside owned root)
      const { canonicalPath } = validateContainedAudioPath(
        generatedPath,
        engineType
      );
      ownedCanonicalAudioPath = canonicalPath;

      if (abortController.signal.aborted || res.destroyed) {
        return;
      }

      // Open the validated file handle ONCE and stream that exact handle
      fileHandle = await fs.promises.open(canonicalPath, "r");
      const audioStream = fileHandle.createReadStream({ autoClose: true });

      res.setHeader("Content-Type", "audio/wav");
      res.setHeader("Content-Disposition", "attachment; filename=tts.wav");

      await pipeline(audioStream, res);
    } catch (error: any) {
      if (error instanceof SynthesisBusyError) {
        if (!res.headersSent) {
          res.status(429).json({
            error: "Service busy",
            message: error.message,
          });
        }
        return;
      }

      if (
        error instanceof SynthesisAbortedError ||
        error?.code === "ERR_STREAM_PREMATURE_CLOSE" ||
        abortController.signal.aborted
      ) {
        logger.log("HTTP TTS request cancelled or client disconnected");
        if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
        return;
      }

      if (isClientValidationError(error)) {
        if (!res.headersSent) {
          res.status(400).json({
            error: "Invalid request",
            message: error instanceof Error ? error.message : "Invalid input",
          });
        }
        return;
      }

      logger.error("Error in ttsHandler:", error);
      if (!res.headersSent) {
        res.status(500).json({ error: "TTS processing failed" });
      } else if (!res.writableEnded) {
        res.destroy();
      }
    } finally {
      res.off("close", onResponseClose);

      if (fileHandle) {
        try {
          await fileHandle.close();
        } catch {
          // Already closed by stream autoClose
        }
      }

      if (ownedCanonicalAudioPath) {
        await safeRemoveCanonicalFile(ownedCanonicalAudioPath);
      }
    }
  }

  app.post(
    "/tts",
    authenticate,
    requireJsonContentType,
    jsonParser,
    handleBodyParserError,
    ttsHandler
  );

  return app;
}

export async function startApp(
  port: number,
  host: string = process.env.HOST?.trim() || DEFAULT_BIND_HOST,
  service: TTSService = getDefaultTtsService()
): Promise<http.Server> {
  if (!process.env.API_KEY?.trim()) {
    const msg =
      "API_KEY environment variable is required to start the HTTP server.";
    logger.error(msg);
    throw new Error(msg);
  }

  try {
    ensureAudioRootDir(service.getEngineType());
    await service.ensureReady();
    logger.log(
      `TTS service (${service.getEngineType()}) successfully initialized.`
    );
  } catch (error) {
    logger.error(
      `Failed to initialize TTS service (${service.getEngineType()}):`,
      error instanceof Error ? error.message : "Unknown error"
    );
    throw error;
  }

  const app = createHttpApp(service);

  return new Promise<http.Server>((resolve, reject) => {
    let settled = false;

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
        logger.error(
          `Port ${port} on ${host} is already in use. Please choose a different port.`
        );
      } else {
        logger.error("Server failed to start:", err.message);
      }
      reject(err);
    };

    const serverInstance = app.listen(port, host, (err?: Error) => {
      // Express 5 passes bind errors to the listen callback
      if (err) {
        fail(err);
        return;
      }
      if (settled) {
        return;
      }
      settled = true;
      activeHttpServer = serverInstance;
      activeServiceForShutdown = service;
      const addr = serverInstance.address();
      const boundDisplay =
        addr && typeof addr === "object"
          ? `http://${addr.address}:${addr.port}`
          : `http://${host}:${port}`;
      logger.log(`Local Voice MCP server running at ${boundDisplay}`);
      resolve(serverInstance);
    });

    serverInstance.once("error", fail);
  });
}

export async function shutdownHttpServer(): Promise<void> {
  const srv = activeHttpServer;
  activeHttpServer = null;
  if (srv) {
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  const svc = activeServiceForShutdown || defaultTtsService;
  activeServiceForShutdown = null;
  if (svc) {
    await svc.shutdown();
  }
}

// For direct execution (e.g., ts-node src/server.ts)
if (require.main === module) {
  (async () => {
    try {
      const host = process.env.HOST?.trim() || DEFAULT_BIND_HOST;
      const envPort = process.env.PORT;
      let port: number;

      if (envPort) {
        port = Number.parseInt(envPort, 10);
        if (isNaN(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid PORT environment variable: ${envPort}`);
        }
      } else {
        port = await findAvailablePort(59125, host);
      }

      await startApp(port, host);

      const handleSignal = async (sig: NodeJS.Signals) => {
        logger.info(`Received ${sig}. Shutting down HTTP server...`);
        try {
          await shutdownHttpServer();
        } finally {
          process.exit(0);
        }
      };

      process.once("SIGINT", () => void handleSignal("SIGINT"));
      process.once("SIGTERM", () => void handleSignal("SIGTERM"));
    } catch (error) {
      logger.error(
        "Failed to start application directly:",
        error instanceof Error ? error.message : "Unknown error"
      );
      process.exit(1);
    }
  })();
}
