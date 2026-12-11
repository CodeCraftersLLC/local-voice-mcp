#!/usr/bin/env node

import { spawn, spawnSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  getQuietModeStatus,
  getUserConfigPath,
  loadRawUserConfigStrict,
  loadUserConfig,
} from "./utils/user-config";
import { resolvePythonExecutable } from "./utils/python-discovery";

export interface RecordedPidInfo {
  pid: number;
  scriptPath?: string;
  processStartTime?: string;
}

const PYTHON_BIN_REGEX = /^(python(\d+(\.\d+)*)?w?|py)(\.exe)?$/i;

// Python flags that consume the next argv token as their value
const PYTHON_FLAGS_WITH_VALUE = new Set(["-W", "-X"]);
// Python flags that run code/modules instead of a script path
const PYTHON_NON_SCRIPT_FLAGS = new Set(["-c", "-m"]);

function resolvePythonPath(): string {
  return resolvePythonExecutable([
    process.env.TRAY_PYTHON_PATH,
    process.env.PYTHON_PATH,
    process.env.CHATTERBOX_PYTHON_PATH,
  ]);
}

function getPackageVersion(): string {
  try {
    const pkg = require("../package.json");
    if (pkg && typeof pkg.version === "string") {
      return pkg.version;
    }
  } catch {
    // Fallback
  }
  return "0.0.0-dev";
}

function getPidFilePath(): string {
  return path.join(path.dirname(getUserConfigPath()), "tray.pid");
}

function getTrayScriptPath(): string {
  const candidate = path.join(__dirname, "../scripts/tray_app.py");
  try {
    return fs.realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

function normalizePathForCompare(p: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync(p);
  } catch {
    resolved = path.resolve(p);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function tokenizeCommandLine(cmdline: string): string[] {
  const tokens: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(cmdline)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

/**
 * Query a platform-specific process creation identity string for `pid` to
 * defend against PID reuse in tray signaling and config lock reclamation.
 */
export function getProcessStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }

  try {
    if (process.platform === "linux") {
      const statPath = `/proc/${pid}/stat`;
      if (fs.existsSync(statPath)) {
        const raw = fs.readFileSync(statPath, "utf-8");
        const closeParenIdx = raw.lastIndexOf(")");
        if (closeParenIdx !== -1) {
          // Fields after ") " start at field 3 (state); field 22 (starttime) is index 19
          const rest = raw.slice(closeParenIdx + 1).trim().split(/\s+/);
          if (rest.length > 19 && /^\d+$/.test(rest[19])) {
            return `linux:${rest[19]}`;
          }
        }
      }
      return null;
    }

    if (process.platform === "win32") {
      const probe = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p -and $p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') }`,
        ],
        { encoding: "utf-8", timeout: 10000 }
      );
      if (
        !probe.error &&
        probe.status === 0 &&
        typeof probe.stdout === "string"
      ) {
        const val = probe.stdout.trim();
        if (val.length > 0) {
          return `win32:${val}`;
        }
      }
      return null;
    }

    // macOS / BSD
    const probe = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf-8",
      timeout: 3000,
    });
    if (
      !probe.error &&
      probe.status === 0 &&
      typeof probe.stdout === "string"
    ) {
      const normalized = probe.stdout.trim().replace(/\s+/g, " ");
      if (normalized.length > 0) {
        return `posix:${normalized}`;
      }
    }
  } catch {
    // Ignore probe errors
  }
  return null;
}

/**
 * Extract the script path executed by a Python invocation (first positional
 * argument after the interpreter and its leading flags). Returns null if the
 * interpreter was invoked with `-c` or `-m` or has no script path.
 */
export function extractExecutedPythonScript(argv: string[]): string | null {
  if (argv.length < 2) {
    return null;
  }

  const exeBase = path.basename(argv[0]);
  if (!PYTHON_BIN_REGEX.test(exeBase)) {
    return null;
  }

  let i = 1;
  while (i < argv.length) {
    const token = argv[i];
    if (!token) {
      i += 1;
      continue;
    }
    if (token === "--") {
      return argv[i + 1] ?? null;
    }
    if (PYTHON_NON_SCRIPT_FLAGS.has(token)) {
      return null;
    }
    if (token.startsWith("-c") || token.startsWith("-m")) {
      return null;
    }
    if (PYTHON_FLAGS_WITH_VALUE.has(token)) {
      i += 2;
      continue;
    }
    if (token.startsWith("-")) {
      i += 1;
      continue;
    }
    // First positional token is the executed script
    return token;
  }

  return null;
}

export function argvMatchesTray(
  argv: string[],
  expectedScriptPath: string
): boolean {
  const executedScript = extractExecutedPythonScript(argv);
  if (!executedScript) {
    return false;
  }
  return (
    normalizePathForCompare(executedScript) ===
    normalizePathForCompare(expectedScriptPath)
  );
}

/**
 * Space-safe check against unquoted POSIX `ps -o args=` output paired with
 * `ps -o comm=`. Verifies the script path appears at the executed-script
 * position immediately after the interpreter and optional leading Python flags
 * (not as a later argument to another Python script such as a formatter).
 */
function posixArgsMatchesTrayAtScriptPosition(
  rawArgs: string,
  comm: string,
  expectedScriptPath: string
): boolean {
  const trimmedComm = comm.trim();
  const exeBase = path.basename(trimmedComm);
  if (!PYTHON_BIN_REGEX.test(exeBase)) {
    return false;
  }

  let remainder = rawArgs.trim();
  if (!remainder) {
    return false;
  }

  // Strip the leading executable path (handles spaces in interpreter path)
  if (remainder.startsWith(trimmedComm)) {
    remainder = remainder.slice(trimmedComm.length);
    if (remainder.length > 0 && !/^\s/.test(remainder)) {
      return false;
    }
  } else {
    // Fallback: strip first whitespace-delimited token if comm was truncated
    const firstSpace = remainder.search(/\s/);
    if (firstSpace === -1) {
      return false;
    }
    const firstTokenBase = path.basename(remainder.slice(0, firstSpace));
    if (!PYTHON_BIN_REGEX.test(firstTokenBase)) {
      return false;
    }
    remainder = remainder.slice(firstSpace);
  }

  // Skip leading Python flags (e.g. -B, -u, -W ignore)
  while (true) {
    remainder = remainder.trimStart();
    if (!remainder.startsWith("-")) {
      break;
    }
    const flagMatch = /^(\S+)(?:\s+|$)/.exec(remainder);
    if (!flagMatch) {
      return false;
    }
    const flag = flagMatch[1];
    if (
      PYTHON_NON_SCRIPT_FLAGS.has(flag) ||
      flag.startsWith("-c") ||
      flag.startsWith("-m")
    ) {
      return false;
    }
    remainder = remainder.slice(flagMatch[0].length);
    if (PYTHON_FLAGS_WITH_VALUE.has(flag)) {
      const valMatch = /^\S+(?:\s+|$)/.exec(remainder.trimStart());
      if (!valMatch) {
        return false;
      }
      remainder = remainder.trimStart().slice(valMatch[0].length);
    }
  }

  const candidates = new Set<string>([
    expectedScriptPath,
    path.resolve(expectedScriptPath),
    getTrayScriptPath(),
  ]);
  try {
    candidates.add(fs.realpathSync(expectedScriptPath));
  } catch {
    // Ignore
  }

  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    if (
      remainder === candidate ||
      (remainder.startsWith(candidate) &&
        /^\s/.test(remainder.slice(candidate.length)))
    ) {
      return true;
    }
  }
  return false;
}

function commandLineMatchesTray(
  cmdline: string,
  expectedScriptPath: string,
  comm?: string
): boolean {
  if (!cmdline.trim()) {
    return false;
  }
  if (comm !== undefined) {
    return posixArgsMatchesTrayAtScriptPosition(
      cmdline,
      comm,
      expectedScriptPath
    );
  }
  return argvMatchesTray(tokenizeCommandLine(cmdline.trim()), expectedScriptPath);
}

function isPidRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return Boolean(err && err.code === "EPERM");
  }
}

export type ProcessIdentityCheck =
  | "match"
  | "not_running"
  | "mismatch"
  | "unknown";

/**
 * Verify that a live PID is a Python interpreter executing tray_app.py at the
 * script position AND (when recorded) matches its OS process creation identity.
 */
function verifyTrayProcess(
  pid: number,
  expectedScriptPath?: string,
  recordedStartTime?: string
): ProcessIdentityCheck {
  if (!isPidRunning(pid)) {
    return "not_running";
  }

  const targetScript = expectedScriptPath || getTrayScriptPath();

  // Verify OS process creation identity first when recorded (prevents PID reuse)
  if (recordedStartTime) {
    const liveStartTime = getProcessStartTime(pid);
    if (!liveStartTime) {
      return "unknown";
    }
    if (liveStartTime !== recordedStartTime) {
      return "mismatch";
    }
  }

  try {
    if (process.platform === "win32") {
      const probe = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
        ],
        { encoding: "utf-8", timeout: 10000 }
      );
      if (
        probe.error ||
        probe.status !== 0 ||
        typeof probe.stdout !== "string"
      ) {
        return "unknown";
      }
      return commandLineMatchesTray(probe.stdout, targetScript)
        ? "match"
        : "mismatch";
    }

    const procCmdline = `/proc/${pid}/cmdline`;
    if (process.platform === "linux" && fs.existsSync(procCmdline)) {
      try {
        const raw = fs.readFileSync(procCmdline);
        const argv = raw
          .toString("utf-8")
          .split("\0")
          .filter((part) => part.length > 0);
        if (argv.length > 0) {
          return argvMatchesTray(argv, targetScript) ? "match" : "mismatch";
        }
      } catch {
        // Fall through to ps probe
      }
    }

    const commProbe = spawnSync("ps", ["-p", String(pid), "-o", "comm="], {
      encoding: "utf-8",
      timeout: 3000,
    });
    const argsProbe = spawnSync("ps", ["-p", String(pid), "-o", "args="], {
      encoding: "utf-8",
      timeout: 3000,
    });
    if (
      commProbe.error ||
      commProbe.status !== 0 ||
      typeof commProbe.stdout !== "string" ||
      argsProbe.error ||
      argsProbe.status !== 0 ||
      typeof argsProbe.stdout !== "string"
    ) {
      return "unknown";
    }
    return commandLineMatchesTray(
      argsProbe.stdout,
      targetScript,
      commProbe.stdout
    )
      ? "match"
      : "mismatch";
  } catch {
    return "unknown";
  }
}

function readRecordedPidInfo(): RecordedPidInfo | null {
  const pidFile = getPidFilePath();
  if (!fs.existsSync(pidFile)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(pidFile, "utf-8").trim();
    if (!raw) {
      return null;
    }
    if (raw.startsWith("{")) {
      const parsed = JSON.parse(raw);
      if (
        typeof parsed?.pid === "number" &&
        Number.isInteger(parsed.pid) &&
        parsed.pid > 0
      ) {
        return {
          pid: parsed.pid,
          ...(typeof parsed.scriptPath === "string" && {
            scriptPath: parsed.scriptPath,
          }),
          ...(typeof parsed.processStartTime === "string" &&
            parsed.processStartTime.length > 0 && {
              processStartTime: parsed.processStartTime,
            }),
        };
      }
      return null;
    }
    const pid = parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? { pid } : null;
  } catch {
    return null;
  }
}

type RunningTrayProbe =
  | { status: "running"; info: RecordedPidInfo }
  | { status: "not_running" }
  | { status: "unknown"; info: RecordedPidInfo };

function probeRunningTray(): RunningTrayProbe {
  const info = readRecordedPidInfo();
  if (!info) {
    return { status: "not_running" };
  }
  const identity = verifyTrayProcess(
    info.pid,
    info.scriptPath,
    info.processStartTime
  );
  if (identity === "match") {
    return { status: "running", info };
  }
  if (identity === "unknown") {
    return { status: "unknown", info };
  }
  return { status: "not_running" };
}

function getRunningTrayInfo(): RecordedPidInfo | null {
  const probe = probeRunningTray();
  return probe.status === "running" ? probe.info : null;
}

async function stopTrayProcess(
  info: RecordedPidInfo,
  timeoutMs = 5000
): Promise<boolean> {
  const identity = verifyTrayProcess(
    info.pid,
    info.scriptPath,
    info.processStartTime
  );
  if (identity === "not_running") {
    return true;
  }
  if (identity !== "match") {
    throw new Error(
      `Refusing to signal PID ${info.pid}: could not verify it is the Local Voice MCP tray process (status: ${identity}).`
    );
  }

  try {
    process.kill(info.pid, "SIGTERM");
  } catch (err: any) {
    if (err && err.code === "ESRCH") {
      return true;
    }
    throw err;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidRunning(info.pid)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isPidRunning(info.pid);
}

function getConfigLockPath(): string {
  return `${getUserConfigPath()}.config.lock`;
}

interface ConfigLockOwner {
  pid: number | null;
  token: string | null;
  startTime: string | null;
}

function readConfigLockOwner(lockPath: string): ConfigLockOwner {
  try {
    const data = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
    if (!data || typeof data !== "object") {
      return { pid: null, token: null, startTime: null };
    }
    const pid =
      typeof data.pid === "number" && Number.isInteger(data.pid) && data.pid > 0
        ? data.pid
        : null;
    const token =
      typeof data.token === "string" && data.token.length > 0
        ? data.token
        : null;
    const startTime =
      typeof data.startTime === "string" && data.startTime.length > 0
        ? data.startTime
        : null;
    return { pid, token, startTime };
  } catch {
    return { pid: null, token: null, startTime: null };
  }
}

function isConfigLockReclaimable(
  lockPath: string,
  staleAfterMs: number
): { reclaimable: boolean; pid: number | null; token: string | null } {
  const { pid, token, startTime } = readConfigLockOwner(lockPath);
  if (pid !== null && token !== null) {
    if (!isPidRunning(pid)) {
      return { reclaimable: true, pid, token };
    }
    // Check process creation identity to detect PID reuse after a crash
    if (startTime !== null) {
      const liveStartTime = getProcessStartTime(pid);
      if (liveStartTime !== null && liveStartTime !== startTime) {
        return { reclaimable: true, pid, token };
      }
    }
    // Safety valve: if a legacy lock without startTime (or unprobeable host)
    // is far older than any valid config write, allow reclamation.
    try {
      const stat = fs.statSync(lockPath);
      const maxLockAgeMs = Math.max(staleAfterMs * 4, 60_000);
      if (startTime === null && Date.now() - stat.mtimeMs > maxLockAgeMs) {
        return { reclaimable: true, pid, token };
      }
    } catch {
      return { reclaimable: false, pid, token };
    }
    return { reclaimable: false, pid, token };
  }

  // Unparseable/incomplete lock file (e.g. crash mid-write): reclaim once aged out
  try {
    const stat = fs.statSync(lockPath);
    return {
      reclaimable: Date.now() - stat.mtimeMs > staleAfterMs,
      pid: null,
      token: null,
    };
  } catch {
    return { reclaimable: false, pid: null, token: null };
  }
}

function tryReclaimStaleConfigLock(
  lockPath: string,
  staleAfterMs: number
): boolean {
  const initial = isConfigLockReclaimable(lockPath, staleAfterMs);
  if (!initial.reclaimable) {
    return false;
  }

  const reclaimGuard = `${lockPath}.reclaim`;
  let guardFd: number;
  try {
    guardFd = fs.openSync(reclaimGuard, "wx", 0o600);
  } catch (err: any) {
    if (err && err.code === "EEXIST") {
      try {
        const stat = fs.statSync(reclaimGuard);
        if (Date.now() - stat.mtimeMs > staleAfterMs) {
          fs.unlinkSync(reclaimGuard);
        }
      } catch {
        // Ignore concurrent cleanup
      }
    }
    return false;
  }

  try {
    const current = isConfigLockReclaimable(lockPath, staleAfterMs);
    if (
      current.reclaimable &&
      current.pid === initial.pid &&
      current.token === initial.token
    ) {
      try {
        fs.unlinkSync(lockPath);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  } finally {
    try {
      fs.closeSync(guardFd);
    } catch {
      // Ignore
    }
    try {
      fs.unlinkSync(reclaimGuard);
    } catch {
      // Ignore
    }
  }
}

async function withConfigLock<T>(
  fn: () => T,
  timeoutMs = 5000,
  staleAfterMs = 15000
): Promise<T> {
  const lockPath = getConfigLockPath();
  const configDir = path.dirname(lockPath);
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  }

  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomBytes(16).toString("hex");
  const startTime = getProcessStartTime(process.pid);
  const payload =
    JSON.stringify({
      pid: process.pid,
      token,
      ...(startTime && { startTime }),
    }) + "\n";
  let fd: number | null = null;

  while (fd === null) {
    try {
      const lockFd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(lockFd, payload);
      } catch (writeErr) {
        try {
          fs.closeSync(lockFd);
        } catch {
          // Ignore
        }
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Ignore
        }
        throw writeErr;
      }
      fd = lockFd;
    } catch (err: any) {
      if (err && err.code === "EEXIST") {
        if (tryReclaimStaleConfigLock(lockPath, staleAfterMs)) {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for config lock at ${lockPath}`);
        }
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      throw err;
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore
    }
    const { token: currentToken } = readConfigLockOwner(lockPath);
    if (currentToken === token) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Ignore
      }
    }
  }
}

/**
 * Atomically write user config via a random sibling temp file created
 * exclusively with mode 0600, preserving restrictive permissions across edits.
 */
export function saveUserConfig(config: Record<string, unknown>): void {
  const configPath = getUserConfigPath();
  const configDir = path.dirname(configPath);
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  }

  const tmpPath = path.join(
    configDir,
    `.config-${crypto.randomBytes(12).toString("hex")}.json`
  );
  const content = JSON.stringify(config, null, 2) + "\n";

  const fd = fs.openSync(tmpPath, "wx", 0o600);
  try {
    fs.writeSync(fd, content, 0, "utf-8");
    try {
      fs.fsyncSync(fd);
    } catch {
      // Best-effort fsync
    }
    fs.closeSync(fd);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Ignore chmod failure on unsupported filesystems
      }
    }
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // May already be closed
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

/**
 * Check whether pystray & Pillow packages are installed WITHOUT importing GUI
 * backends (so headless Linux sessions do not trigger pip install).
 * After confirming installation, verifies GUI backend importability separately.
 */
async function ensureTrayDependencies(pythonPath: string): Promise<void> {
  const packagesInstalled = await new Promise<boolean>((resolve) => {
    const check = spawn(
      pythonPath,
      [
        "-c",
        "import importlib.util, sys; sys.exit(0 if (importlib.util.find_spec('pystray') and importlib.util.find_spec('PIL')) else 1)",
      ],
      { stdio: "ignore" }
    );
    check.on("close", (code) => resolve(code === 0));
    check.on("error", () => resolve(false));
  });

  if (!packagesInstalled) {
    console.error(
      "[local-voice-mcp-tray] Installing Python tray dependencies (pystray, Pillow)..."
    );
    const requirementsPath = path.join(
      __dirname,
      "../scripts/requirements-tray.txt"
    );
    const packageArgs = fs.existsSync(requirementsPath)
      ? ["-r", requirementsPath]
      : ["pystray>=0.19.5", "Pillow>=10.0.0"];

    const runPip = (extraArgs: string[]): Promise<boolean> =>
      new Promise((resolve) => {
        const pip = spawn(
          pythonPath,
          ["-m", "pip", "install", "-q", ...extraArgs, ...packageArgs],
          { stdio: "inherit" }
        );
        pip.on("close", (code) => resolve(code === 0));
        pip.on("error", () => resolve(false));
      });

    const installed =
      (await runPip([])) ||
      (await runPip(["--user", "--break-system-packages"]));

    if (!installed) {
      throw new Error(
        `Failed to install tray dependencies using ${pythonPath}. Run manually: ${pythonPath} -m pip install pystray Pillow`
      );
    }
  }

  // Verify the GUI backend can actually initialize (separates missing display /
  // backend errors from missing Python packages).
  const backendCheck = await new Promise<{ ok: boolean; stderr: string }>(
    (resolve) => {
      let stderr = "";
      const probe = spawn(
        pythonPath,
        [
          "-c",
          "import pystray, PIL; import sys; sys.exit(0 if getattr(pystray.Icon, 'HAS_MENU', True) else 2)",
        ],
        { stdio: ["ignore", "ignore", "pipe"] }
      );
      probe.stderr?.on("data", (d: Buffer | string) => {
        stderr += d.toString();
      });
      probe.on("close", (code) => {
        if (code === 0) {
          resolve({ ok: true, stderr: "" });
        } else if (code === 2) {
          resolve({
            ok: false,
            stderr:
              "Active pystray backend does not support tray menus (Xorg fallback). Install GTK/AppIndicator support (e.g. python3-gi and gir1.2-ayatanaappindicator3-0.1) or use CLI controls (--quiet, --volume, --status).",
          });
        } else {
          resolve({ ok: false, stderr: stderr.trim() });
        }
      });
      probe.on("error", (err) => {
        resolve({ ok: false, stderr: err.message });
      });
    }
  );

  if (!backendCheck.ok) {
    throw new Error(
      `Desktop GUI tray backend is unavailable (${pythonPath}): ${
        backendCheck.stderr ||
        "No graphical display or supported system tray backend found."
      }`
    );
  }
}

function printHelp(): void {
  console.log(`Usage: local-voice-mcp-tray [options]

Options:
  -d, --background          Launch the system tray / menu bar icon in the background
  --stop                    Stop a running background tray icon process
  --status                  Show current Quiet Mode, volume config, and tray PID status
  --quiet <on|off>          Enable or disable Quiet Mode from the command line
  --volume <0-100|default>  Set playback volume override (or 'default' to clear)
  --force                   Terminate existing tray instance and start a replacement
  -v, --version             Show version number
  -h, --help                Show this help message
`);
}

export type ParsedTrayCommand =
  | { action: "help" }
  | { action: "version" }
  | { action: "status" }
  | { action: "stop" }
  | { action: "quiet"; enabled: boolean }
  | { action: "volume"; value: number | null }
  | { action: "launch"; background: boolean; force: boolean };

/**
 * Strictly validate all CLI options upfront before probing processes,
 * installing packages, or launching any GUI process.
 */
export function parseTrayCliArgs(args: string[]): ParsedTrayCommand {
  if (args.length === 0) {
    return { action: "launch", background: false, force: false };
  }

  let help = false;
  let version = false;
  let status = false;
  let stop = false;
  let quietVal: boolean | undefined;
  let volumeVal: number | null | undefined;
  let background = false;
  let force = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case "-h":
      case "--help":
        help = true;
        break;
      case "-v":
      case "--version":
        version = true;
        break;
      case "--status":
        status = true;
        break;
      case "--stop":
        stop = true;
        break;
      case "-d":
      case "--background":
        background = true;
        break;
      case "--force":
        force = true;
        break;
      case "--quiet": {
        const next = args[++i];
        const lower = (next ?? "").toLowerCase();
        if (lower !== "on" && lower !== "off") {
          throw new Error("Error: --quiet requires 'on' or 'off'");
        }
        quietVal = lower === "on";
        break;
      }
      case "--volume": {
        const next = args[++i];
        if (next === undefined || next.trim() === "") {
          throw new Error(
            "Error: --volume requires an integer 0-100 or 'default'"
          );
        }
        const raw = next.trim().toLowerCase();
        if (raw === "default" || raw === "reset") {
          volumeVal = null;
        } else {
          const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
          if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
            throw new Error(
              "Error: --volume must be an integer 0-100 or 'default'"
            );
          }
          volumeVal = parsed;
        }
        break;
      }
      default:
        throw new Error(
          `Unknown option or argument: '${arg}'. Run 'local-voice-mcp-tray --help' for usage.`
        );
    }
  }

  if (help) {
    return { action: "help" };
  }
  if (version) {
    return { action: "version" };
  }

  const exclusiveCount =
    Number(status) +
    Number(stop) +
    Number(quietVal !== undefined) +
    Number(volumeVal !== undefined) +
    Number(background || force);

  if (exclusiveCount > 1) {
    // Allow -d/--background combined with --force
    const onlyLaunchFlags =
      !status && !stop && quietVal === undefined && volumeVal === undefined;
    if (!onlyLaunchFlags) {
      throw new Error(
        "Error: Conflicting options provided. Run 'local-voice-mcp-tray --help' for usage."
      );
    }
  }

  if (status) {
    return { action: "status" };
  }
  if (stop) {
    return { action: "stop" };
  }
  if (quietVal !== undefined) {
    return { action: "quiet", enabled: quietVal };
  }
  if (volumeVal !== undefined) {
    return { action: "volume", value: volumeVal };
  }
  return { action: "launch", background, force };
}

async function main(): Promise<void> {
  const command = parseTrayCliArgs(process.argv.slice(2));

  if (command.action === "help") {
    printHelp();
    return;
  }

  if (command.action === "version") {
    console.log(getPackageVersion());
    return;
  }

  if (command.action === "status") {
    const config = loadUserConfig();
    const quiet = getQuietModeStatus(config);
    const trayProbe = probeRunningTray();
    const trayRunning: boolean | "unknown" =
      trayProbe.status === "running"
        ? true
        : trayProbe.status === "unknown"
          ? "unknown"
          : false;
    const trayPid =
      trayProbe.status === "not_running" ? null : trayProbe.info.pid;

    console.log(
      JSON.stringify(
        {
          trayRunning,
          trayState: trayProbe.status,
          trayPid,
          quietMode: quiet.active,
          ...(quiet.reason && { quietReason: quiet.reason }),
          ...(quiet.quietUntil && { quietUntil: quiet.quietUntil }),
          volume: config.volume ?? "default",
          useMaleVoice: config.useMaleVoice ?? "default",
          configFile: getUserConfigPath(),
          platform: os.platform(),
        },
        null,
        2
      )
    );
    return;
  }

  if (command.action === "quiet") {
    await withConfigLock(() => {
      const config = loadRawUserConfigStrict();
      config.quietMode = command.enabled;
      config.quietUntil = null;
      saveUserConfig(config);
    });
    console.log(`Quiet Mode ${command.enabled ? "enabled" : "disabled"}.`);
    return;
  }

  if (command.action === "volume") {
    await withConfigLock(() => {
      const config = loadRawUserConfigStrict();
      config.volume = command.value;
      saveUserConfig(config);
    });
    if (command.value === null) {
      console.log("Playback volume reset to default.");
    } else {
      console.log(`Playback volume set to ${command.value}%.`);
    }
    return;
  }

  if (command.action === "stop") {
    const probe = probeRunningTray();
    if (probe.status === "not_running") {
      console.log("Local Voice MCP tray is not currently running.");
      return;
    }
    if (probe.status === "unknown") {
      console.error(
        `Failed to verify whether live PID ${probe.info.pid} is the Local Voice MCP tray; refusing to send signal.`
      );
      process.exit(1);
    }
    const trayInfo = probe.info;
    try {
      const stopped = await stopTrayProcess(trayInfo);
      if (stopped) {
        console.log(`Stopped Local Voice MCP tray (PID ${trayInfo.pid}).`);
      } else {
        console.error(
          `Timed out waiting for Local Voice MCP tray (PID ${trayInfo.pid}) to stop.`
        );
        process.exit(1);
      }
    } catch (err) {
      console.error(
        `Failed to stop PID ${trayInfo.pid}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      process.exit(1);
    }
    return;
  }

  // action === "launch"
  const { background, force } = command;
  const initialProbe = probeRunningTray();
  if (initialProbe.status === "unknown") {
    console.error(
      `Warning: could not verify whether PID ${initialProbe.info.pid} is the Local Voice MCP tray; falling back to the single-instance lock.`
    );
  } else if (initialProbe.status === "running") {
    const existingInfo = initialProbe.info;
    if (!force) {
      console.log(
        `Local Voice MCP tray is already running (PID ${existingInfo.pid}).`
      );
      return;
    }
    const stopped = await stopTrayProcess(existingInfo);
    if (!stopped) {
      throw new Error(
        `Timed out waiting for existing tray instance (PID ${existingInfo.pid}) to exit.`
      );
    }
  }

  const pythonPath = resolvePythonPath();
  await ensureTrayDependencies(pythonPath);

  const scriptPath = path.join(__dirname, "../scripts/tray_app.py");
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Tray script not found at: ${scriptPath}`);
  }

  if (background) {
    const readyDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "local-voice-mcp-tray-")
    );
    try {
      fs.chmodSync(readyDir, 0o700);
    } catch {
      // Best-effort permission hardening (no-op on Windows)
    }
    const readyFile = path.join(readyDir, "ready");
    const pyArgs = [
      scriptPath,
      "--ready-file",
      readyFile,
      ...(force ? ["--force"] : []),
    ];

    const child = spawn(pythonPath, pyArgs, {
      detached: true,
      stdio: "ignore",
    });

    type StartupResult =
      | { outcome: "started"; pid: number }
      | { outcome: "already_running" };
    const startupTimeoutMs = force ? 15000 : 10000;

    const terminateHungChild = async (): Promise<void> => {
      const childPid = child.pid;
      const isLiveChild = (): boolean =>
        childPid !== undefined &&
        child.exitCode === null &&
        child.signalCode === null &&
        isPidRunning(childPid);

      if (!isLiveChild()) {
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
      const stopDeadline = Date.now() + 2000;
      while (Date.now() < stopDeadline) {
        if (!isLiveChild()) {
          return;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (isLiveChild()) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }
    };

    let startupResult: StartupResult;
    let timedOut = false;
    try {
      startupResult = await new Promise<StartupResult>((resolve, reject) => {
        let settled = false;
        const done = (err?: Error, result?: StartupResult) => {
          if (settled) {
            return;
          }
          settled = true;
          clearInterval(pollTimer);
          clearTimeout(timeoutTimer);
          child.removeListener("error", onError);
          child.removeListener("exit", onExit);
          if (err) {
            reject(err);
          } else if (result) {
            resolve(result);
          }
        };

        const checkReadyMarker = () => {
          if (settled || !fs.existsSync(readyFile)) {
            return;
          }
          try {
            const raw = fs.readFileSync(readyFile, "utf-8").trim();
            if (raw === "already_running") {
              done(undefined, { outcome: "already_running" });
              return;
            }
            if (raw.startsWith("error:")) {
              const message = raw.slice(6).trim() || "Tray startup failed.";
              done(new Error(message));
              return;
            }
            const readyPrefix = raw.startsWith("ready:") ? raw.slice(6) : raw;
            const markerPid = parseInt(readyPrefix, 10);
            const isValidReadyPid =
              Number.isInteger(markerPid) &&
              markerPid > 0 &&
              (markerPid === child.pid
                ? child.exitCode === null && child.signalCode === null
                : isPidRunning(markerPid));
            if (isValidReadyPid) {
              done(undefined, { outcome: "started", pid: markerPid });
            }
          } catch {
            // Marker may still be flushing; retry next poll
          }
        };

        const onError = (err: Error) => {
          done(new Error(`Failed to start tray app: ${err.message}`));
        };

        const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
          checkReadyMarker();
          if (settled) {
            return;
          }
          done(
            new Error(
              `Tray app exited before signaling readiness (code=${code ?? "null"}, signal=${sig ?? "null"})`
            )
          );
        };

        const pollTimer = setInterval(checkReadyMarker, 100);

        const timeoutTimer = setTimeout(() => {
          checkReadyMarker();
          if (settled) {
            return;
          }
          timedOut = true;
          done(
            new Error(
              `Timed out after ${startupTimeoutMs / 1000}s waiting for Local Voice MCP tray to initialize.`
            )
          );
        }, startupTimeoutMs);

        child.on("error", onError);
        child.on("exit", onExit);
      });
    } catch (err) {
      if (timedOut) {
        await terminateHungChild();
      }
      throw err;
    } finally {
      try {
        fs.rmSync(readyDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }

    if (startupResult.outcome === "already_running") {
      const running = getRunningTrayInfo();
      console.log(
        running
          ? `Local Voice MCP tray is already running (PID ${running.pid}).`
          : "Local Voice MCP tray is already running."
      );
      return;
    }

    child.unref();
    console.log(
      `Started Local Voice MCP tray in background (PID ${startupResult.pid}).`
    );
    return;
  }

  const pyArgs = [scriptPath, ...(force ? ["--force"] : [])];
  const child = spawn(pythonPath, pyArgs, { stdio: "inherit" });
  child.on("close", (code, signal) => {
    if (signal) {
      process.exit(1);
    }
    process.exit(code ?? 1);
  });
  child.on("error", (err) => {
    console.error(`Failed to start tray app: ${err.message}`);
    process.exit(1);
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
