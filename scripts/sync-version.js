#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const packageJsonPath = path.join(rootDir, "package.json");
const serverJsonPath = path.join(rootDir, "server.json");

const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
const server = JSON.parse(fs.readFileSync(serverJsonPath, "utf-8"));

const checkOnly = process.argv.includes("--check");

if (checkOnly) {
  const mismatches = [];
  if (server.version !== pkg.version) {
    mismatches.push(
      `server.json version (${server.version}) !== package.json version (${pkg.version})`
    );
  }
  if (!Array.isArray(server.packages) || server.packages.length === 0) {
    mismatches.push("server.json packages array is missing or empty");
  } else {
    for (const entry of server.packages) {
      if (entry.version !== pkg.version) {
        mismatches.push(
          `server.json package ${entry.identifier || "<unknown>"} version (${entry.version}) !== package.json version (${pkg.version})`
        );
      }
    }
  }
  if (mismatches.length > 0) {
    console.error("Version metadata mismatch:\n- " + mismatches.join("\n- "));
    process.exit(1);
  }
  console.log(`Version metadata verified: ${pkg.version}`);
  process.exit(0);
}

server.version = pkg.version;
if (Array.isArray(server.packages)) {
  for (const entry of server.packages) {
    entry.version = pkg.version;
  }
}

fs.writeFileSync(serverJsonPath, JSON.stringify(server, null, 2) + "\n", "utf-8");
console.log(`Synchronized server.json to version ${pkg.version}`);
