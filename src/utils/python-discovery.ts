import { spawnSync } from "child_process";

/**
 * Probe a Python executable candidate (including launchers/shims such as `py` on
 * Windows) and return its concrete `sys.executable` path when runnable.
 */
export function resolveInterpreterExecutable(candidate: string): string | null {
  try {
    const probeArgs =
      candidate.toLowerCase() === "py" || candidate.toLowerCase() === "py.exe"
        ? ["-3", "-c", "import sys; print(sys.executable)"]
        : ["-c", "import sys; print(sys.executable)"];

    const probe = spawnSync(candidate, probeArgs, {
      encoding: "utf-8",
      timeout: 5000,
    });
    if (
      probe &&
      !probe.error &&
      probe.status === 0 &&
      typeof probe.stdout === "string"
    ) {
      const resolved = probe.stdout.trim();
      if (resolved.length > 0) {
        return resolved;
      }
      return candidate;
    }
  } catch {
    // Ignore probe errors (e.g. mocked child_process without spawnSync)
  }
  return null;
}

/**
 * Discover a runnable Python 3 interpreter across macOS, Linux, and Windows,
 * honoring explicit environment overrides first.
 */
export function resolvePythonExecutable(
  envOverrides: Array<string | undefined> = []
): string {
  for (const override of envOverrides) {
    const trimmed = override?.trim();
    if (trimmed) {
      return resolveInterpreterExecutable(trimmed) || trimmed;
    }
  }

  const candidates =
    process.platform === "win32"
      ? ["python", "py", "python3"]
      : ["python3", "python"];

  for (const candidate of candidates) {
    const resolved = resolveInterpreterExecutable(candidate);
    if (resolved) {
      return resolved;
    }
  }

  return process.platform === "win32" ? "python" : "python3";
}
