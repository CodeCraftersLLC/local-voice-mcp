import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export type AudioEngineKind = "chatterbox" | "kokoro";

/**
 * Tracks canonical paths of temporary audio files created/owned by this process
 * so automatic cleanup never deletes pre-existing or user-owned files.
 */
const ownedAudioFiles = new Set<string>();

function normalizeForPrefixCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

export function isPathInsideRoot(candidate: string, root: string): boolean {
  const normCandidate = normalizeForPrefixCompare(path.resolve(candidate));
  const normRoot = normalizeForPrefixCompare(path.resolve(root));
  const rootWithSep = normRoot.endsWith(path.sep)
    ? normRoot
    : normRoot + path.sep;
  return normCandidate.startsWith(rootWithSep);
}

/**
 * Check whether a raw path string is a Windows UNC, network share, or device path
 * before performing any filesystem lookup (prevents outbound SMB authentication).
 */
export function isUncOrDevicePath(rawPath: string): boolean {
  if (!rawPath) {
    return false;
  }
  return (
    rawPath.startsWith("\\\\") ||
    rawPath.startsWith("//") ||
    rawPath.startsWith("\\\\?\\") ||
    rawPath.startsWith("\\\\.\\")
  );
}

/**
 * Resolve the configured or default private per-user audio output directory.
 * All engines, HTTP streaming, and MCP playback resolve against this same root.
 */
export function getConfiguredAudioRootDir(engineType?: AudioEngineKind): string {
  const engineOverride =
    engineType === "kokoro"
      ? process.env.KOKORO_OUTPUT_DIR
      : engineType === "chatterbox"
        ? process.env.CHATTERBOX_OUTPUT_DIR
        : process.env.TTS_ENGINE?.toLowerCase() === "kokoro"
          ? process.env.KOKORO_OUTPUT_DIR
          : process.env.CHATTERBOX_OUTPUT_DIR;

  const rawDir = engineOverride?.trim() || process.env.TTS_OUTPUT_DIR?.trim();
  if (rawDir) {
    if (isUncOrDevicePath(rawDir) || rawDir.includes("\0")) {
      throw new Error(`Invalid audio output directory: ${rawDir}`);
    }
    return path.resolve(rawDir);
  }

  const uidSuffix =
    typeof process.getuid === "function" ? `-${process.getuid()}` : "";
  return path.join(os.tmpdir(), `local-voice-mcp${uidSuffix}`);
}

/**
 * Ensure the audio output root exists with private (0700) permissions, is not a
 * symlink, and is owned by the current user on POSIX hosts.
 * Returns the canonical realpath of the root directory.
 */
export function ensureAudioRootDir(engineType?: AudioEngineKind): string {
  const rootPath = getConfiguredAudioRootDir(engineType);

  if (!fs.existsSync(rootPath)) {
    fs.mkdirSync(rootPath, { recursive: true, mode: 0o700 });
  }

  // Reject symlinked root and verify directory ownership on POSIX
  if (typeof fs.lstatSync === "function") {
    const lstat = fs.lstatSync(rootPath);
    if (lstat && typeof lstat.isSymbolicLink === "function" && lstat.isSymbolicLink()) {
      throw new Error(
        `Audio output directory cannot be a symbolic link: ${rootPath}`
      );
    }
    if (lstat && typeof lstat.isDirectory === "function" && !lstat.isDirectory()) {
      throw new Error(`Audio output path is not a directory: ${rootPath}`);
    }
    if (
      typeof process.getuid === "function" &&
      lstat &&
      typeof lstat.uid === "number" &&
      lstat.uid !== process.getuid()
    ) {
      throw new Error(
        `Audio output directory "${rootPath}" is owned by UID ${lstat.uid}, expected UID ${process.getuid()}`
      );
    }
    if (process.platform !== "win32" && typeof fs.chmodSync === "function") {
      try {
        fs.chmodSync(rootPath, 0o700);
      } catch {
        // Best-effort tighten permissions
      }
    }
  }

  try {
    return typeof fs.realpathSync === "function"
      ? fs.realpathSync(rootPath)
      : path.resolve(rootPath);
  } catch {
    return path.resolve(rootPath);
  }
}

function safeRealpath(targetPath: string): string {
  try {
    return typeof fs.realpathSync === "function"
      ? fs.realpathSync(targetPath)
      : path.resolve(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Register a canonical audio file path as owned by this service process.
 */
export function registerOwnedAudioFile(filePath: string): string {
  const canonical = safeRealpath(filePath);
  ownedAudioFiles.add(normalizeForPrefixCompare(canonical));
  return canonical;
}

export function isOwnedAudioFile(filePath: string): boolean {
  const canonical = safeRealpath(filePath);
  return ownedAudioFiles.has(normalizeForPrefixCompare(canonical));
}

export function untrackOwnedAudioFile(filePath: string): void {
  const canonical = safeRealpath(filePath);
  ownedAudioFiles.delete(normalizeForPrefixCompare(canonical));
}

export function clearOwnedAudioFilesForTest(): void {
  ownedAudioFiles.clear();
}

/**
 * Atomically reserve a unique, private (0600) WAV file inside the owned audio
 * root using exclusive creation (`wx`), preventing concurrent filename collisions.
 */
export function allocateUniqueAudioFile(
  prefix: string,
  engineType?: AudioEngineKind
): string {
  const rootDir = ensureAudioRootDir(engineType);
  const fileName = `${prefix}-${Date.now()}-${crypto.randomUUID()}.wav`;
  const filePath = path.join(rootDir, fileName);

  if (typeof fs.openSync === "function") {
    const fd = fs.openSync(filePath, "wx", 0o600);
    try {
      if (typeof fs.closeSync === "function") {
        fs.closeSync(fd);
      }
    } catch {
      // Ignore close error
    }
  }

  return registerOwnedAudioFile(filePath);
}

export interface ContainedAudioResult {
  canonicalPath: string;
  rootDir: string;
}

/**
 * Validate that `filePath` is an existing regular file strictly contained within
 * the canonical owned audio root, with NO symlink at the final component or any
 * intermediate directory component inside the root.
 */
export function validateContainedAudioPath(
  filePath: string,
  engineType?: AudioEngineKind
): ContainedAudioResult {
  if (!filePath || typeof filePath !== "string" || filePath.includes("\0")) {
    throw new Error("Invalid audio file path");
  }
  if (isUncOrDevicePath(filePath)) {
    throw new Error("UNC and device paths are not allowed for audio files");
  }

  const rootDir = ensureAudioRootDir(engineType);
  const resolvedInput = path.resolve(filePath);

  if (!fs.existsSync(resolvedInput)) {
    throw new Error(`Audio file not found: ${resolvedInput}`);
  }

  // First check lstat on the target itself to reject final-component symlinks
  if (typeof fs.lstatSync === "function") {
    const targetLstat = fs.lstatSync(resolvedInput);
    if (targetLstat) {
      if (
        typeof targetLstat.isSymbolicLink === "function" &&
        targetLstat.isSymbolicLink()
      ) {
        throw new Error(
          `Symbolic links are not allowed for audio files: ${resolvedInput}`
        );
      }
      if (typeof targetLstat.isFile === "function" && !targetLstat.isFile()) {
        throw new Error(`Audio path is not a regular file: ${resolvedInput}`);
      }
    }
  } else {
    const targetStat = fs.statSync(resolvedInput);
    if (!targetStat.isFile()) {
      throw new Error(`Audio path is not a regular file: ${resolvedInput}`);
    }
  }

  // Resolve canonical path (follows any OS-level temp prefix like /var -> /private/var
  // on macOS, while catching symlinked parent directories that escape rootDir).
  const canonicalPath = safeRealpath(resolvedInput);
  if (!isPathInsideRoot(canonicalPath, rootDir)) {
    throw new Error(
      `Audio file "${resolvedInput}" resolves outside the allowed audio directory "${rootDir}"`
    );
  }

  // Also ensure no intermediate component between rootDir and the target is a symlink
  // when walking from rootDir using the relative path of the requested location.
  if (typeof fs.lstatSync === "function") {
    const canonicalParent = safeRealpath(path.dirname(resolvedInput));
    const configuredRoot = path.resolve(getConfiguredAudioRootDir(engineType));
    let relFromRoot: string | null = null;
    if (isPathInsideRoot(resolvedInput, rootDir)) {
      relFromRoot = path.relative(rootDir, resolvedInput);
    } else if (isPathInsideRoot(resolvedInput, configuredRoot)) {
      relFromRoot = path.relative(configuredRoot, resolvedInput);
    }

    if (relFromRoot && !relFromRoot.startsWith("..")) {
      let current = rootDir;
      for (const segment of relFromRoot.split(path.sep)) {
        if (!segment || segment === ".") {
          continue;
        }
        current = path.join(current, segment);
        if (fs.existsSync(current)) {
          const segStat = fs.lstatSync(current);
          if (
            segStat &&
            typeof segStat.isSymbolicLink === "function" &&
            segStat.isSymbolicLink()
          ) {
            throw new Error(
              `Audio path traverses a symbolic link component: ${current}`
            );
          }
        }
      }
    } else if (
      canonicalParent !== rootDir &&
      !isPathInsideRoot(canonicalParent, rootDir)
    ) {
      throw new Error(
        `Audio file parent directory resolves outside "${rootDir}"`
      );
    }
  }

  return { canonicalPath, rootDir };
}
