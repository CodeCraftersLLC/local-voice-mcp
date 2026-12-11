#!/usr/bin/env python3
"""
Cross-platform system tray / menu bar controller for Local Voice MCP.
Supports macOS, Windows, and Linux (Ubuntu).
"""
from __future__ import annotations

import atexit
from datetime import datetime, timedelta, timezone
import errno
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid

# Hide macOS Dock icon before initializing GUI event loop so this acts as a pure menu bar app
if sys.platform == "darwin":
    try:
        import AppKit  # Provided via pyobjc (installed automatically with pystray on macOS)

        AppKit.NSApplication.sharedApplication().setActivationPolicy_(
            AppKit.NSApplicationActivationPolicyAccessory
        )
    except Exception:
        pass

import pystray
from PIL import Image, ImageDraw

CONFIG_PATH_ENV = os.environ.get("LOCAL_VOICE_MCP_CONFIG")
if CONFIG_PATH_ENV:
    CONFIG_FILE = os.path.abspath(os.path.expanduser(CONFIG_PATH_ENV))
    CONFIG_DIR = os.path.dirname(CONFIG_FILE)
else:
    CONFIG_DIR = os.path.expanduser("~/.local-voice-mcp")
    CONFIG_FILE = os.path.join(CONFIG_DIR, "config.json")

PID_FILE = os.path.join(CONFIG_DIR, "tray.pid")
LOCK_FILE = os.path.join(CONFIG_DIR, "tray.lock")
CONFIG_LOCK_FILE = f"{CONFIG_FILE}.config.lock"
SCRIPT_REALPATH = os.path.realpath(__file__)
PYTHON_BIN_PATTERN = re.compile(r"^(python(\d+(\.\d+)*)?w?|py)(\.exe)?$", re.IGNORECASE)
PYTHON_FLAGS_WITH_VALUE = {"-W", "-X"}
PYTHON_NON_SCRIPT_FLAGS = {"-c", "-m"}

# Single strict ISO-8601 grammar matching src/utils/user-config.ts exactly
STRICT_ISO_TIMESTAMP_RE = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))?$"
)

DEFAULT_CONFIG = {
    "quietMode": False,
    "quietUntil": None,
    "volume": None,
    "useMaleVoice": None,
}

# Keep lock file handle open for the process lifetime so the OS releases it automatically on exit
_lock_file_handle = None
_last_lock_error: str | None = None


def ensure_config_dir():
    os.makedirs(CONFIG_DIR, mode=0o700, exist_ok=True)


def is_pid_running(pid: int) -> bool:
    """Cross-platform process liveness check without terminating Windows processes."""
    if pid <= 0:
        return False

    if sys.platform == "win32":
        import ctypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        ERROR_ACCESS_DENIED = 5

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not handle:
            return kernel32.GetLastError() == ERROR_ACCESS_DENIED
        try:
            exit_code = ctypes.c_ulong()
            if kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return exit_code.value == STILL_ACTIVE
            return False
        finally:
            kernel32.CloseHandle(handle)

    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def get_process_start_time(pid: int) -> str | None:
    """
    Query OS process creation identity for `pid` to defend against PID reuse in
    tray process verification and shared config lock reclamation.
    """
    if not isinstance(pid, int) or pid <= 0:
        return None

    try:
        if sys.platform.startswith("linux"):
            stat_path = f"/proc/{pid}/stat"
            if os.path.exists(stat_path):
                with open(stat_path, "r", encoding="utf-8", errors="replace") as f:
                    raw = f.read()
                close_paren = raw.rfind(")")
                if close_paren != -1:
                    rest = raw[close_paren + 1 :].strip().split()
                    if len(rest) > 19 and rest[19].isdigit():
                        return f"linux:{rest[19]}"
            return None

        if sys.platform == "win32":
            result = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    f"$p = Get-CimInstance Win32_Process -Filter 'ProcessId={int(pid)}'; if ($p -and $p.CreationDate) {{ $p.CreationDate.ToUniversalTime().ToString('o') }}",
                ],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            if result.returncode == 0 and result.stdout and result.stdout.strip():
                return f"win32:{result.stdout.strip()}"
            return None

        # macOS / BSD
        result = subprocess.run(
            ["ps", "-p", str(int(pid)), "-o", "lstart="],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        if result.returncode == 0 and result.stdout:
            normalized = " ".join(result.stdout.strip().split())
            if normalized:
                return f"posix:{normalized}"
    except Exception:
        pass
    return None


def _normalize_path_for_compare(p: str) -> str:
    try:
        resolved = os.path.realpath(p)
    except Exception:
        resolved = os.path.abspath(p)
    return os.path.normcase(resolved)


def _extract_executed_python_script(argv: list[str]) -> str | None:
    """
    Return the executed script path (first positional argument after Python
    executable and its leading flags). Returns None for `-c`/`-m` or missing script.
    """
    if len(argv) < 2:
        return None
    exe_name = os.path.basename(argv[0].strip('"').strip("'"))
    if not PYTHON_BIN_PATTERN.match(exe_name):
        return None

    idx = 1
    while idx < len(argv):
        token = argv[idx].strip('"').strip("'")
        if not token:
            idx += 1
            continue
        if token == "--":
            return argv[idx + 1].strip('"').strip("'") if idx + 1 < len(argv) else None
        if token in PYTHON_NON_SCRIPT_FLAGS or token.startswith("-c") or token.startswith("-m"):
            return None
        if token in PYTHON_FLAGS_WITH_VALUE:
            idx += 2
            continue
        if token.startswith("-"):
            idx += 1
            continue
        return token
    return None


def _argv_matches_tray(argv: list[str], expected_script_path: str | None) -> bool:
    """Verify exact argv tokens represent a Python interpreter executing tray_app.py."""
    executed_script = _extract_executed_python_script(argv)
    if not executed_script:
        return False
    expected_norm = _normalize_path_for_compare(expected_script_path or SCRIPT_REALPATH)
    return _normalize_path_for_compare(executed_script) == expected_norm


def _posix_args_matches_tray_at_script_position(
    raw_args: str, comm: str, expected_script_path: str | None
) -> bool:
    """
    Space-safe check against unquoted POSIX `ps -o args=` paired with `ps -o comm=`.
    Verifies the script path appears at the executed-script position immediately
    after the interpreter and optional leading Python flags.
    """
    trimmed_comm = comm.strip()
    exe_name = os.path.basename(trimmed_comm)
    if not PYTHON_BIN_PATTERN.match(exe_name):
        return False

    remainder = raw_args.strip()
    if not remainder:
        return False

    if remainder.startswith(trimmed_comm):
        remainder = remainder[len(trimmed_comm) :]
        if remainder and not remainder[0].isspace():
            return False
    else:
        parts = remainder.split(None, 1)
        if len(parts) < 2:
            return False
        if not PYTHON_BIN_PATTERN.match(os.path.basename(parts[0])):
            return False
        remainder = parts[1]

    while True:
        remainder = remainder.lstrip()
        if not remainder.startswith("-"):
            break
        m = re.match(r"^(\S+)(?:\s+|$)", remainder)
        if not m:
            return False
        flag = m.group(1)
        if flag in PYTHON_NON_SCRIPT_FLAGS or flag.startswith("-c") or flag.startswith("-m"):
            return False
        remainder = remainder[m.end() :]
        if flag in PYTHON_FLAGS_WITH_VALUE:
            vm = re.match(r"^\S+(?:\s+|$)", remainder.lstrip())
            if not vm:
                return False
            remainder = remainder.lstrip()[vm.end() :]

    candidates = {SCRIPT_REALPATH, os.path.abspath(__file__)}
    if expected_script_path:
        candidates.add(expected_script_path)
        candidates.add(os.path.realpath(expected_script_path))

    for candidate in candidates:
        if not candidate:
            continue
        if remainder == candidate or (
            remainder.startswith(candidate)
            and len(remainder) > len(candidate)
            and remainder[len(candidate)].isspace()
        ):
            return True
    return False


def _command_line_matches_tray(
    cmdline: str, expected_script_path: str | None, comm: str | None = None
) -> bool:
    """Verify interpreter + script position, preserving paths that contain spaces."""
    if not cmdline or not cmdline.strip():
        return False

    if comm is not None:
        return _posix_args_matches_tray_at_script_position(
            cmdline, comm, expected_script_path
        )

    try:
        tokens = shlex.split(cmdline, posix=(sys.platform != "win32"))
    except ValueError:
        tokens = cmdline.split()
    return _argv_matches_tray(tokens, expected_script_path)


def is_tray_process(
    pid: int,
    expected_script_path: str | None = None,
    expected_start_time: str | None = None,
) -> bool:
    """Verify that a live PID is a Python interpreter executing this tray_app.py script."""
    if not is_pid_running(pid):
        return False

    if expected_start_time:
        live_start_time = get_process_start_time(pid)
        if not live_start_time or live_start_time != expected_start_time:
            return False

    try:
        if sys.platform == "win32":
            result = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    f"(Get-CimInstance Win32_Process -Filter 'ProcessId={int(pid)}').CommandLine",
                ],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            if result.returncode != 0:
                return False
            return _command_line_matches_tray(result.stdout or "", expected_script_path)

        proc_cmdline = f"/proc/{int(pid)}/cmdline"
        if os.path.exists(proc_cmdline):
            try:
                with open(proc_cmdline, "rb") as f:
                    raw = f.read()
                argv = [
                    part.decode("utf-8", errors="replace")
                    for part in raw.split(b"\x00")
                    if part
                ]
                if argv:
                    return _argv_matches_tray(argv, expected_script_path)
            except OSError:
                pass

        comm_res = subprocess.run(
            ["ps", "-p", str(int(pid)), "-o", "comm="],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        args_res = subprocess.run(
            ["ps", "-p", str(int(pid)), "-o", "args="],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        if comm_res.returncode != 0 or args_res.returncode != 0:
            return False
        return _command_line_matches_tray(
            args_res.stdout or "", expected_script_path, comm=comm_res.stdout or ""
        )
    except Exception:
        return False


def read_recorded_pid_info() -> tuple[int | None, str | None, str | None]:
    if not os.path.exists(PID_FILE):
        return None, None, None
    try:
        with open(PID_FILE, "r", encoding="utf-8") as f:
            raw = f.read().strip()
        if not raw:
            return None, None, None
        if raw.startswith("{"):
            data = json.loads(raw)
            pid = data.get("pid")
            script_path = (
                data.get("scriptPath") if isinstance(data.get("scriptPath"), str) else None
            )
            start_time = (
                data.get("processStartTime")
                if isinstance(data.get("processStartTime"), str)
                and data.get("processStartTime")
                else None
            )
            return (
                int(pid) if isinstance(pid, int) and pid > 0 else None,
                script_path,
                start_time,
            )
        pid = int(raw)
        return (pid if pid > 0 else None), None, None
    except Exception:
        return None, None, None


def write_pid_file(pid: int) -> None:
    ensure_config_dir()
    start_time = get_process_start_time(pid)
    payload = {
        "pid": pid,
        "script": "tray_app.py",
        "scriptPath": SCRIPT_REALPATH,
        "executable": os.path.realpath(sys.executable),
        "startedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    if start_time:
        payload["processStartTime"] = start_time

    fd, tmp_path = tempfile.mkstemp(prefix=".tray-pid-", suffix=".json", dir=CONFIG_DIR)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
            json.dump(payload, tmp_file)
            tmp_file.write("\n")
        os.replace(tmp_path, PID_FILE)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def terminate_process(
    pid: int,
    expected_script_path: str | None = None,
    expected_start_time: str | None = None,
) -> bool:
    """Terminate an existing tray_app.py process safely across platforms."""
    if not is_tray_process(pid, expected_script_path, expected_start_time):
        return False

    try:
        if sys.platform == "win32":
            import ctypes

            PROCESS_TERMINATE = 0x0001
            kernel32 = ctypes.windll.kernel32
            handle = kernel32.OpenProcess(PROCESS_TERMINATE, False, int(pid))
            if not handle:
                return False
            try:
                return bool(kernel32.TerminateProcess(handle, 0))
            finally:
                kernel32.CloseHandle(handle)
        else:
            os.kill(pid, signal.SIGTERM)
            return True
    except OSError:
        return False


def _try_acquire_os_lock() -> tuple[str, object]:
    """
    Atomically acquire a non-blocking exclusive OS file lock on LOCK_FILE.
    Returns:
      - ("acquired", handle): exclusive lock held
      - ("locked", None): lock is held by another live instance
      - ("error", exc): filesystem/permission error opening directory or lock file
    """
    try:
        ensure_config_dir()
        handle = open(LOCK_FILE, "a+", encoding="utf-8")
    except OSError as exc:
        return "error", exc

    try:
        if sys.platform == "win32":
            import msvcrt

            handle.seek(0)
            if handle.read(1) == "":
                handle.write("0")
                handle.flush()
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        return "acquired", handle
    except BlockingIOError:
        handle.close()
        return "locked", None
    except OSError as exc:
        handle.close()
        if sys.platform == "win32":
            if exc.errno in (errno.EACCES, errno.EDEADLK):
                return "locked", None
        elif exc.errno in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
            return "locked", None
        return "error", exc


def _release_os_lock(handle) -> None:
    if handle is None:
        return
    try:
        if sys.platform == "win32":
            import msvcrt

            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
    except OSError:
        pass
    try:
        handle.close()
    except OSError:
        pass


def acquire_single_instance_lock(force: bool = False) -> str:
    """
    Atomically acquire the single-instance lock.
    Returns:
      - "acquired": lock acquired by this process
      - "already_running": another instance holds the lock and force=False
      - "timeout": force=True failed to replace the existing instance before deadline
      - "error": filesystem or permission error prevented accessing the lock file
    """
    global _lock_file_handle, _last_lock_error
    _last_lock_error = None

    status, handle_or_err = _try_acquire_os_lock()
    if status == "error":
        _last_lock_error = (
            f"Cannot acquire Local Voice MCP tray lock at {LOCK_FILE}: {handle_or_err}"
        )
        print(_last_lock_error, file=sys.stderr)
        return "error"

    handle = handle_or_err if status == "acquired" else None
    if handle is None:
        pid_info = read_recorded_pid_info()
        existing_pid = pid_info[0]
        recorded_script = pid_info[1]
        recorded_start_time = pid_info[2] if len(pid_info) > 2 else None
        if not force:
            pid_msg = f" (PID {existing_pid})" if existing_pid else ""
            print(
                f"Local Voice MCP tray is already running{pid_msg}.",
                file=sys.stderr,
            )
            return "already_running"

        if existing_pid and existing_pid != os.getpid():
            if recorded_start_time is not None:
                terminate_process(existing_pid, recorded_script, recorded_start_time)
            else:
                terminate_process(existing_pid, recorded_script)

        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            time.sleep(0.1)
            retry_status, retry_val = _try_acquire_os_lock()
            if retry_status == "acquired":
                handle = retry_val
                break
            if retry_status == "error":
                _last_lock_error = (
                    f"Cannot acquire Local Voice MCP tray lock at {LOCK_FILE}: {retry_val}"
                )
                print(_last_lock_error, file=sys.stderr)
                return "error"

        if handle is None:
            _last_lock_error = (
                "Timed out waiting for existing Local Voice MCP tray instance to exit."
            )
            print(_last_lock_error, file=sys.stderr)
            return "timeout"

    _lock_file_handle = handle
    write_pid_file(os.getpid())

    def cleanup():
        global _lock_file_handle
        try:
            recorded_pid = read_recorded_pid_info()[0]
            if recorded_pid == os.getpid() and os.path.exists(PID_FILE):
                os.remove(PID_FILE)
        except Exception:
            pass
        _release_os_lock(_lock_file_handle)
        _lock_file_handle = None

    atexit.register(cleanup)
    return "acquired"


def load_config_strict() -> dict:
    """
    Read and parse CONFIG_FILE strictly for read-modify-write updates.
    Creates/returns defaults if missing, but raises on read/JSON/type errors so
    tray updates never silently overwrite a malformed user config file.
    """
    ensure_config_dir()
    if not os.path.exists(CONFIG_FILE):
        return dict(DEFAULT_CONFIG)
    with open(CONFIG_FILE, "r", encoding="utf-8") as f:
        raw = f.read()
    if not raw.strip():
        return dict(DEFAULT_CONFIG)
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError(f"Expected JSON object in {CONFIG_FILE}")
    merged = dict(DEFAULT_CONFIG)
    merged.update(data)
    return merged


def load_config() -> dict:
    """Forgiving read-only config reader for status display and icon rendering."""
    if not os.path.exists(CONFIG_FILE):
        return dict(DEFAULT_CONFIG)
    try:
        return load_config_strict()
    except Exception:
        return dict(DEFAULT_CONFIG)


def save_config(config: dict) -> None:
    ensure_config_dir()
    fd, tmp_path = tempfile.mkstemp(prefix=".config-", suffix=".json", dir=CONFIG_DIR)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
            json.dump(config, tmp_file, indent=2, allow_nan=False)
            tmp_file.write("\n")
        os.replace(tmp_path, CONFIG_FILE)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def _read_config_lock_owner(lock_path: str) -> tuple[int | None, str | None, str | None]:
    try:
        with open(lock_path, "r", encoding="utf-8") as f:
            data = json.loads(f.read())
        if not isinstance(data, dict):
            return None, None, None
        pid = data.get("pid")
        token = data.get("token")
        start_time = data.get("startTime")
        return (
            pid if isinstance(pid, int) and pid > 0 else None,
            token if isinstance(token, str) and token else None,
            start_time if isinstance(start_time, str) and start_time else None,
        )
    except (OSError, ValueError):
        return None, None, None


def _is_config_lock_reclaimable(
    lock_path: str, stale_after_s: float
) -> tuple[bool, int | None, str | None]:
    pid, token, start_time = _read_config_lock_owner(lock_path)
    if pid is not None and token is not None:
        if not is_pid_running(pid):
            return True, pid, token
        if start_time is not None:
            live_start_time = get_process_start_time(pid)
            if live_start_time is not None and live_start_time != start_time:
                return True, pid, token
        try:
            age = time.time() - os.path.getmtime(lock_path)
            max_lock_age_s = max(stale_after_s * 4.0, 60.0)
            if start_time is None and age > max_lock_age_s:
                return True, pid, token
        except OSError:
            return False, pid, token
        return False, pid, token

    # Unparseable/incomplete lock file (e.g. crash mid-write): reclaim once aged out
    try:
        age = time.time() - os.path.getmtime(lock_path)
        return age > stale_after_s, None, None
    except OSError:
        return False, None, None


def _try_reclaim_stale_config_lock(lock_path: str, stale_after_s: float) -> bool:
    reclaimable, orig_pid, orig_token = _is_config_lock_reclaimable(
        lock_path, stale_after_s
    )
    if not reclaimable:
        return False

    reclaim_guard = f"{lock_path}.reclaim"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW

    guard_fd = None
    try:
        guard_fd = os.open(reclaim_guard, flags, 0o600)
    except FileExistsError:
        try:
            if time.time() - os.path.getmtime(reclaim_guard) > stale_after_s:
                os.remove(reclaim_guard)
        except OSError:
            pass
        return False
    except OSError:
        return False

    try:
        still_reclaimable, cur_pid, cur_token = _is_config_lock_reclaimable(
            lock_path, stale_after_s
        )
        if still_reclaimable and cur_pid == orig_pid and cur_token == orig_token:
            try:
                os.remove(lock_path)
                return True
            except OSError:
                return False
        return False
    finally:
        try:
            os.close(guard_fd)
        except OSError:
            pass
        try:
            os.remove(reclaim_guard)
        except OSError:
            pass


def acquire_config_lock(
    timeout_s: float = 5.0, stale_after_s: float = 15.0
) -> tuple[int, str]:
    """
    Acquire a cross-language ownership-verified exclusive lockfile (shared with Node
    tray-cli.ts) to serialize read-modify-write updates to config.json.
    """
    ensure_config_dir()
    deadline = time.monotonic() + timeout_s
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW

    token = uuid.uuid4().hex
    start_time = get_process_start_time(os.getpid())
    lock_record: dict[str, object] = {"pid": os.getpid(), "token": token}
    if start_time:
        lock_record["startTime"] = start_time
    payload = json.dumps(lock_record).encode("utf-8") + b"\n"

    while True:
        try:
            fd = os.open(CONFIG_LOCK_FILE, flags, 0o600)
            try:
                os.write(fd, payload)
            except OSError:
                try:
                    os.close(fd)
                except OSError:
                    pass
                try:
                    os.remove(CONFIG_LOCK_FILE)
                except OSError:
                    pass
                raise
            return fd, token
        except FileExistsError:
            if _try_reclaim_stale_config_lock(CONFIG_LOCK_FILE, stale_after_s):
                continue
            if time.monotonic() >= deadline:
                raise TimeoutError(
                    f"Timed out waiting for config lock at {CONFIG_LOCK_FILE}"
                )
            time.sleep(0.05)


def release_config_lock(fd: int, token: str) -> None:
    try:
        os.close(fd)
    except OSError:
        pass
    _, current_token, _ = _read_config_lock_owner(CONFIG_LOCK_FILE)
    if current_token == token:
        try:
            os.remove(CONFIG_LOCK_FILE)
        except OSError:
            pass


def ensure_config_file_exists() -> None:
    """Create default config.json under the shared config lock if it does not yet exist."""
    if os.path.exists(CONFIG_FILE):
        return
    lock_info = None
    try:
        lock_info = acquire_config_lock()
        if not os.path.exists(CONFIG_FILE):
            save_config(dict(DEFAULT_CONFIG))
    finally:
        if lock_info is not None:
            release_config_lock(lock_info[0], lock_info[1])


def parse_iso_utc(value) -> datetime | None:
    """
    Parse an ISO-8601 timestamp using the strict cross-language grammar shared
    with src/utils/user-config.ts.
    """
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed:
        return None
    m = STRICT_ISO_TIMESTAMP_RE.match(trimmed)
    if not m:
        return None

    year = int(m.group(1))
    month = int(m.group(2))
    day = int(m.group(3))
    hour = int(m.group(4))
    minute = int(m.group(5))
    second = int(m.group(6)) if m.group(6) is not None else 0
    frac_raw = m.group(7) or ""
    microsecond = int(frac_raw.ljust(6, "0")[:6]) if frac_raw else 0

    if hour > 23 or minute > 59 or second > 59:
        return None

    tz = timezone.utc
    if m.group(9):
        sign = -1 if m.group(9) == "-" else 1
        tz_hours = int(m.group(10))
        tz_mins = int(m.group(11))
        if tz_hours > 23 or tz_mins > 59:
            return None
        tz = timezone(timedelta(minutes=sign * (tz_hours * 60 + tz_mins)))

    try:
        dt = datetime(year, month, day, hour, minute, second, microsecond, tzinfo=tz)
    except ValueError:
        return None
    return dt.astimezone(timezone.utc)


def is_quiet_active(config: dict | None = None, now: datetime | None = None) -> bool:
    cfg = config if config is not None else load_config()
    if cfg.get("quietMode") is True:
        return True
    until_dt = parse_iso_utc(cfg.get("quietUntil"))
    current = now if now is not None else datetime.now(timezone.utc)
    if until_dt and until_dt > current:
        return True
    return False


def _config_display_snapshot(cfg: dict) -> tuple:
    """Capture all config fields reflected in the tray icon and menu labels."""
    return (
        is_quiet_active(cfg),
        cfg.get("quietMode") is True,
        cfg.get("quietUntil"),
        cfg.get("volume"),
        cfg.get("useMaleVoice"),
    )


def create_speaker_icon(muted: bool) -> Image.Image:
    """Draw a high-contrast 64x64 RGBA speaker icon visible on both dark and light bars."""
    size = 64
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    draw.rounded_rectangle(
        (4, 4, 60, 60),
        radius=14,
        fill=(30, 34, 42, 220) if not muted else (60, 24, 28, 230),
        outline=(220, 225, 235, 200) if not muted else (240, 100, 100, 220),
        width=2,
    )

    cone = [(14, 25), (23, 25), (34, 15), (34, 49), (23, 39), (14, 39)]
    draw.polygon(cone, fill=(245, 247, 250, 255))

    if not muted:
        draw.arc((32, 20, 45, 44), start=-55, end=55, fill=(110, 231, 183, 255), width=3)
        draw.arc((36, 13, 54, 51), start=-55, end=55, fill=(110, 231, 183, 255), width=3)
    else:
        draw.line((40, 23, 53, 41), fill=(248, 113, 113, 255), width=4)
        draw.line((40, 41, 53, 23), fill=(248, 113, 113, 255), width=4)

    return img


def write_ready_marker(ready_file: str | None, payload: str | None = None) -> None:
    if not ready_file:
        return
    content = payload if payload is not None else f"ready:{os.getpid()}\n"
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        fd = os.open(ready_file, flags, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
    except OSError:
        pass


def run_on_main_thread(fn) -> None:
    """
    On macOS (AppKit / macOS 26+), NSStatusItem UI mutations such as setMenu:,
    setHidden:, and setToolTip: must run on the main thread or BoardServices
    raises SIGTRAP. Dispatch onto the AppKit main queue when called from a worker thread.
    """
    if sys.platform == "darwin" and threading.current_thread() is not threading.main_thread():
        try:
            from PyObjCTools import AppHelper

            AppHelper.callAfter(fn)
            return
        except Exception:
            pass
    fn()


def backend_supports_menu() -> bool:
    """Check whether the active pystray backend supports menus (False on Xorg fallback)."""
    return bool(getattr(pystray.Icon, "HAS_MENU", True))


def build_tray_app(ready_file: str | None = None):
    stop_event = threading.Event()
    initial_cfg = load_config()
    initial_snapshot = _config_display_snapshot(initial_cfg)
    initial_quiet = initial_snapshot[0]
    displayed_state = {"snapshot": initial_snapshot}

    def _apply_refresh(icon_obj, cfg: dict):
        snapshot = _config_display_snapshot(cfg)
        muted = snapshot[0]
        displayed_state["snapshot"] = snapshot
        icon_obj.icon = create_speaker_icon(muted)
        icon_obj.title = (
            "Local Voice MCP — Quiet Mode ON"
            if muted
            else "Local Voice MCP — Active"
        )
        icon_obj.update_menu()

    def refresh_icon(icon_obj, cfg: dict | None = None):
        current_cfg = cfg if cfg is not None else load_config()
        run_on_main_thread(lambda: _apply_refresh(icon_obj, current_cfg))

    def update_config(icon_obj, mutator):
        lock_info = None
        try:
            lock_info = acquire_config_lock()
            cfg = load_config_strict()
            mutator(cfg)
            save_config(cfg)
        except (OSError, ValueError, TimeoutError) as exc:
            print(
                f"Refusing to overwrite config at {CONFIG_FILE}: {exc}",
                file=sys.stderr,
            )
            return
        finally:
            if lock_info is not None:
                release_config_lock(lock_info[0], lock_info[1])
        refresh_icon(icon_obj, cfg)

    def toggle_quiet_mode(icon_obj, _item):
        def _mutate(cfg):
            currently_quiet = is_quiet_active(cfg)
            cfg["quietMode"] = not currently_quiet
            cfg["quietUntil"] = None

        update_config(icon_obj, _mutate)

    def set_snooze_minutes(minutes: int):
        def _handler(icon_obj, _item):
            def _mutate(cfg):
                cfg["quietMode"] = False
                until = datetime.now(timezone.utc) + timedelta(minutes=minutes)
                cfg["quietUntil"] = until.isoformat().replace("+00:00", "Z")

            update_config(icon_obj, _mutate)

        return _handler

    def resume_audio_now(icon_obj, _item):
        def _mutate(cfg):
            cfg["quietMode"] = False
            cfg["quietUntil"] = None

        update_config(icon_obj, _mutate)

    def set_volume_option(vol_value):
        def _handler(icon_obj, _item):
            def _mutate(cfg):
                cfg["volume"] = vol_value

            update_config(icon_obj, _mutate)

        return _handler

    def is_volume_checked(vol_value):
        def _check(_item):
            return load_config().get("volume") == vol_value

        return _check

    def set_voice_option(male_value):
        def _handler(icon_obj, _item):
            def _mutate(cfg):
                cfg["useMaleVoice"] = male_value

            update_config(icon_obj, _mutate)

        return _handler

    def is_voice_checked(male_value):
        def _check(_item):
            return load_config().get("useMaleVoice") == male_value

        return _check

    def get_status_label(_item):
        cfg = load_config()
        if cfg.get("quietMode") is True:
            return "Status: Muted (Quiet Mode)"
        until_dt = parse_iso_utc(cfg.get("quietUntil"))
        if until_dt and until_dt > datetime.now(timezone.utc):
            local_time = until_dt.astimezone().strftime("%H:%M")
            return f"Status: Paused until {local_time}"
        return "Status: Audio Active"

    def open_config_file(_icon_obj, _item):
        try:
            ensure_config_file_exists()
            if sys.platform == "darwin":
                subprocess.Popen(["open", CONFIG_FILE])
            elif sys.platform == "win32":
                os.startfile(CONFIG_FILE)  # type: ignore[attr-defined]
            else:
                subprocess.Popen(["xdg-open", CONFIG_FILE])
        except Exception as exc:
            print(f"Failed to open config file: {exc}", file=sys.stderr)

    def exit_app(icon_obj, _item):
        stop_event.set()
        icon_obj.stop()

    menu = pystray.Menu(
        pystray.MenuItem(get_status_label, None, enabled=False),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem(
            "Quiet Mode",
            toggle_quiet_mode,
            checked=lambda _item: is_quiet_active(),
        ),
        pystray.MenuItem(
            "Disable Temporarily",
            pystray.Menu(
                pystray.MenuItem("For 15 Minutes", set_snooze_minutes(15)),
                pystray.MenuItem("For 30 Minutes", set_snooze_minutes(30)),
                pystray.MenuItem("For 1 Hour", set_snooze_minutes(60)),
                pystray.MenuItem("For 2 Hours", set_snooze_minutes(120)),
                pystray.Menu.SEPARATOR,
                pystray.MenuItem("Resume Audio Now", resume_audio_now),
            ),
        ),
        pystray.MenuItem(
            "Playback Volume",
            pystray.Menu(
                pystray.MenuItem(
                    "Default (Env / 50%)",
                    set_volume_option(None),
                    checked=is_volume_checked(None),
                    radio=True,
                ),
                pystray.MenuItem(
                    "25%",
                    set_volume_option(25),
                    checked=is_volume_checked(25),
                    radio=True,
                ),
                pystray.MenuItem(
                    "50%",
                    set_volume_option(50),
                    checked=is_volume_checked(50),
                    radio=True,
                ),
                pystray.MenuItem(
                    "75%",
                    set_volume_option(75),
                    checked=is_volume_checked(75),
                    radio=True,
                ),
                pystray.MenuItem(
                    "100%",
                    set_volume_option(100),
                    checked=is_volume_checked(100),
                    radio=True,
                ),
            ),
        ),
        pystray.MenuItem(
            "Chatterbox Voice",
            pystray.Menu(
                pystray.MenuItem(
                    "Default (Env)",
                    set_voice_option(None),
                    checked=is_voice_checked(None),
                    radio=True,
                ),
                pystray.MenuItem(
                    "Female Voice",
                    set_voice_option(False),
                    checked=is_voice_checked(False),
                    radio=True,
                ),
                pystray.MenuItem(
                    "Male Voice",
                    set_voice_option(True),
                    checked=is_voice_checked(True),
                    radio=True,
                ),
            ),
        ),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("Open Config File...", open_config_file),
        pystray.MenuItem("Quit Tray", exit_app),
    )

    tray_icon = pystray.Icon(
        "LocalVoiceMCP",
        create_speaker_icon(initial_quiet),
        "Local Voice MCP — Quiet Mode ON"
        if initial_quiet
        else "Local Voice MCP — Active",
        menu=menu,
    )

    def setup(icon_obj):
        def _finish_startup_on_main():
            if stop_event.is_set():
                icon_obj.stop()
                return

            if not backend_supports_menu():
                msg = (
                    "System tray menus are unsupported by the active pystray backend "
                    "(Xorg fallback). Install GTK/AppIndicator support "
                    "(e.g., python3-gi and gir1.2-ayatanaappindicator3-0.1) or use CLI controls."
                )
                print(msg, file=sys.stderr)
                write_ready_marker(ready_file, f"error:{msg}\n")
                stop_event.set()
                icon_obj.stop()
                return

            if sys.platform == "darwin":
                try:
                    import AppKit

                    AppKit.NSApplication.sharedApplication().setActivationPolicy_(
                        AppKit.NSApplicationActivationPolicyAccessory
                    )
                except Exception:
                    pass

            icon_obj.visible = True
            _apply_refresh(icon_obj, load_config())
            write_ready_marker(ready_file, f"ready:{os.getpid()}\n")

        run_on_main_thread(_finish_startup_on_main)

        def watch_loop():
            while not stop_event.wait(2.0):
                cfg = load_config()
                current_snapshot = _config_display_snapshot(cfg)
                if current_snapshot != displayed_state["snapshot"]:
                    refresh_icon(icon_obj, cfg)

        watcher = threading.Thread(target=watch_loop, daemon=True)
        watcher.start()

    return tray_icon, setup, stop_event


def _parse_ready_file_arg(argv: list[str]) -> str | None:
    for idx, arg in enumerate(argv):
        if arg == "--ready-file" and idx + 1 < len(argv):
            return argv[idx + 1]
    return None


def main():
    force = "--force" in sys.argv
    ready_file = _parse_ready_file_arg(sys.argv[1:])

    if not backend_supports_menu():
        msg = (
            "System tray menus are unsupported by the active pystray backend "
            "(Xorg fallback). Install GTK/AppIndicator support "
            "(e.g., python3-gi and gir1.2-ayatanaappindicator3-0.1) or use CLI controls."
        )
        print(msg, file=sys.stderr)
        write_ready_marker(ready_file, f"error:{msg}\n")
        sys.exit(1)

    lock_result = acquire_single_instance_lock(force=force)
    if lock_result == "already_running":
        write_ready_marker(ready_file, "already_running\n")
        sys.exit(0)
    if lock_result != "acquired":
        detail = _last_lock_error or f"Failed to acquire tray lock ({lock_result})."
        write_ready_marker(ready_file, f"error:{detail}\n")
        sys.exit(1)

    load_config()
    tray_icon, setup, stop_event = build_tray_app(ready_file=ready_file)

    def _handle_sigterm(_signum, _frame):
        stop_event.set()
        try:
            tray_icon.stop()
        except Exception:
            pass

    try:
        signal.signal(signal.SIGTERM, _handle_sigterm)
    except Exception:
        pass

    if stop_event.is_set():
        sys.exit(0)

    tray_icon.run(setup=setup)


if __name__ == "__main__":
    main()
