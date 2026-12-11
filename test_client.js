const axios = require("axios");
const fs = require("fs");
const { pipeline } = require("stream/promises");

const API_KEY = process.env.API_KEY;
const SERVER_URL = process.env.TTS_URL || "http://127.0.0.1:59125/tts";
const OUTPUT_FILE = "test_output.wav";

async function readStreamToString(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

async function testTTS() {
  if (!API_KEY) {
    throw new Error("API_KEY environment variable is required.");
  }

  const response = await axios.post(
    SERVER_URL,
    {
      text: "Hello world, this is a test of the Local Voice MCP HTTP server.",
      options: {
        referenceAudio: "female-reference-voice.wav",
      },
    },
    {
      responseType: "stream",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": API_KEY,
      },
    }
  );

  const writer = fs.createWriteStream(OUTPUT_FILE);
  try {
    await pipeline(response.data, writer);
  } catch (err) {
    try {
      if (fs.existsSync(OUTPUT_FILE)) {
        fs.unlinkSync(OUTPUT_FILE);
      }
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

testTTS()
  .then(() => {
    console.log(`Test completed. Audio saved to ${OUTPUT_FILE}`);
  })
  .catch(async (error) => {
    if (error && error.response) {
      console.error(`Test failed with status ${error.response.status}:`);
      try {
        const raw =
          error.response.data && typeof error.response.data.on === "function"
            ? await readStreamToString(error.response.data)
            : String(error.response.data ?? "");
        try {
          console.error("Error details:", JSON.parse(raw));
        } catch {
          console.error("Response data:", raw);
        }
      } catch (readErr) {
        console.error("Failed to read error response:", readErr.message);
      }
    } else if (error && error.request) {
      console.error("No response received:", error.message);
    } else {
      console.error("Request error:", error ? error.message : error);
    }
    process.exit(1);
  });
