#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { TTSTools, ALL_TOOLS, executeToolAndHandleErrors } from "./tools";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { logger } from "../utils/logger";

export function getServerVersion(): string {
  try {
    // From both src/mcp/ and dist/mcp/, package.json is two directories up.
    const pkg = require("../../package.json");
    if (pkg && typeof pkg.version === "string" && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    logger.warn("Failed to load package.json. Using dev version.");
  }
  return "0.0.0-dev";
}

const version = getServerVersion();

// Create server with capabilities BEFORE setting up handlers
const server = new Server(
  {
    name: "local-voice-mcp",
    version,
  },
  {
    capabilities: {
      tools: {
        list: true,
        call: true,
      },
    },
  }
);

// Create TTS tools instance
const ttsTools = new TTSTools();

let shutdownInProgress = false;

export async function shutdownMCPServer(): Promise<void> {
  logger.info("Closing MCP server and cleaning up active workers...");
  try {
    await ttsTools.shutdown();
  } catch (error) {
    logger.error(
      "Error shutting down TTS tools:",
      error instanceof Error ? error.message : String(error)
    );
  }
  try {
    if (typeof (server as any).close === "function") {
      await (server as any).close();
    }
  } catch (error) {
    logger.error(
      "Error closing MCP server:",
      error instanceof Error ? error.message : String(error)
    );
  }
}

// Set up request handlers AFTER capabilities are configured
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: ALL_TOOLS,
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  return await executeToolAndHandleErrors(
    request.params.name,
    request.params.arguments || {},
    ttsTools
  );
});

// Connect stdio transport FIRST so cold model downloads (e.g. Kokoro) never
// block the MCP initialize/tools-list handshake, then start initialization in background.
async function startServer(): Promise<void> {
  const transport = new StdioServerTransport();
  try {
    await server.connect(transport);
    logger.log(
      `Local Voice MCP Server v${version} connected on stdio transport`
    );
  } catch (error) {
    logger.error(
      "Failed to start MCP server:",
      error instanceof Error ? error.message : "Unknown error"
    );
    throw error;
  }

  // Kick off background engine initialization without blocking protocol messages
  if (typeof (ttsTools as any).startBackgroundInitialization === "function") {
    ttsTools.startBackgroundInitialization();
  }
}

export async function createMCPServer(): Promise<void> {
  await startServer();
}

// Start the server if this file is run directly
if (require.main === module) {
  startServer().catch((error) => {
    logger.error(
      "Failed to start MCP server:",
      error instanceof Error ? error.message : "Unknown error"
    );
    process.exit(1);
  });

  const shutdownSignals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
  shutdownSignals.forEach((signal) => {
    process.on(signal, async () => {
      if (shutdownInProgress) return;
      shutdownInProgress = true;

      logger.info(`Shutting down due to ${signal}...`);

      const forceShutdownTimer = setTimeout(() => {
        logger.error("Forced shutdown after 10 seconds");
        process.exit(1);
      }, 10000);
      if (typeof forceShutdownTimer.unref === "function") {
        forceShutdownTimer.unref();
      }

      try {
        await shutdownMCPServer();
        clearTimeout(forceShutdownTimer);
        logger.info("Server shut down gracefully.");
        process.exit(0);
      } catch (error) {
        logger.error(
          "Error during shutdown:",
          error instanceof Error ? error.message : "Unknown error"
        );
        process.exit(1);
      }
    });
  });
}
