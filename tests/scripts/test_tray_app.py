"""Unit tests for scripts/tray_app.py locking, timestamp parity, identity, and error handling."""

from __future__ import annotations

from datetime import datetime, timezone
import errno
import importlib.util
import json
import os
import sys
import tempfile
import types
import unittest
from unittest import mock


def _load_tray_module():
    """Load scripts/tray_app.py with GUI modules unconditionally stubbed so headless hosts never fail."""
    script_path = os.path.abspath(
        os.path.join(os.path.dirname(__file__), "../../scripts/tray_app.py")
    )

    pystray_stub = types.ModuleType("pystray")

    class _FakeIcon:
        HAS_MENU = True

        def __init__(self, *args, **kwargs):
            self.args = args
            self.kwargs = kwargs
            self.visible = False
            self.icon = None
            self.title = ""

        def update_menu(self):
            pass

        def stop(self):
            pass

        def run(self, setup=None):
            if setup:
                setup(self)

    class _FakeMenu:
        SEPARATOR = object()

        def __init__(self, *items):
            self.items = items

    class _FakeMenuItem:
        def __init__(self, *args, **kwargs):
            self.args = args
            self.kwargs = kwargs

    pystray_stub.Icon = _FakeIcon  # type: ignore[attr-defined]
    pystray_stub.Menu = _FakeMenu  # type: ignore[attr-defined]
    pystray_stub.MenuItem = _FakeMenuItem  # type: ignore[attr-defined]

    pil_stub = types.ModuleType("PIL")
    pil_image_stub = types.ModuleType("PIL.Image")
    pil_image_stub.Image = object  # type: ignore[attr-defined]
    pil_image_stub.new = lambda *a, **kw: object()  # type: ignore[attr-defined]
    pil_draw_stub = types.ModuleType("PIL.ImageDraw")
    pil_draw_stub.Draw = lambda _img: types.SimpleNamespace(  # type: ignore[attr-defined]
        rounded_rectangle=lambda *a, **kw: None,
        polygon=lambda *a, **kw: None,
        arc=lambda *a, **kw: None,
        line=lambda *a, **kw: None,
    )
    pil_stub.Image = pil_image_stub  # type: ignore[attr-defined]
    pil_stub.ImageDraw = pil_draw_stub  # type: ignore[attr-defined]

    stubbed_modules = {
        "pystray": pystray_stub,
        "PIL": pil_stub,
        "PIL.Image": pil_image_stub,
        "PIL.ImageDraw": pil_draw_stub,
    }

    with mock.patch.dict(sys.modules, stubbed_modules):
        spec = importlib.util.spec_from_file_location("tray_app_under_test", script_path)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module


tray_app = _load_tray_module()


class TestTrayLocking(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.orig_config_dir = tray_app.CONFIG_DIR
        self.orig_config_file = tray_app.CONFIG_FILE
        self.orig_pid_file = tray_app.PID_FILE
        self.orig_lock_file = tray_app.LOCK_FILE
        self.orig_config_lock_file = tray_app.CONFIG_LOCK_FILE
        self.orig_handle = tray_app._lock_file_handle

        tray_app.CONFIG_DIR = self.tmpdir.name
        tray_app.CONFIG_FILE = os.path.join(self.tmpdir.name, "config.json")
        tray_app.PID_FILE = os.path.join(self.tmpdir.name, "tray.pid")
        tray_app.LOCK_FILE = os.path.join(self.tmpdir.name, "tray.lock")
        tray_app.CONFIG_LOCK_FILE = f"{tray_app.CONFIG_FILE}.config.lock"
        tray_app._lock_file_handle = None
        tray_app._last_lock_error = None

    def tearDown(self):
        if tray_app._lock_file_handle is not None:
            tray_app._release_os_lock(tray_app._lock_file_handle)
            tray_app._lock_file_handle = None
        tray_app.CONFIG_DIR = self.orig_config_dir
        tray_app.CONFIG_FILE = self.orig_config_file
        tray_app.PID_FILE = self.orig_pid_file
        tray_app.LOCK_FILE = self.orig_lock_file
        tray_app.CONFIG_LOCK_FILE = self.orig_config_lock_file
        tray_app._lock_file_handle = self.orig_handle
        self.tmpdir.cleanup()

    def test_try_acquire_os_lock_acquired_and_locked_posix(self):
        if sys.platform == "win32":
            self.skipTest("POSIX flock test")

        status1, handle1 = tray_app._try_acquire_os_lock()
        self.assertEqual(status1, "acquired")
        self.assertIsNotNone(handle1)
        try:
            status2, handle2 = tray_app._try_acquire_os_lock()
            self.assertEqual(status2, "locked")
            self.assertIsNone(handle2)
        finally:
            tray_app._release_os_lock(handle1)

    def test_try_acquire_os_lock_maps_posix_eacces_and_eagain_to_locked(self):
        fake_fcntl = types.SimpleNamespace(
            LOCK_EX=2,
            LOCK_NB=4,
            flock=mock.Mock(),
        )
        for err_no in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
            fake_fcntl.flock.side_effect = OSError(err_no, "lock held")
            with mock.patch.object(sys, "platform", "linux"), mock.patch.dict(
                sys.modules, {"fcntl": fake_fcntl}
            ):
                status, val = tray_app._try_acquire_os_lock()
                self.assertEqual(status, "locked")
                self.assertIsNone(val)

    def test_try_acquire_os_lock_maps_posix_io_error_to_error(self):
        fake_fcntl = types.SimpleNamespace(
            LOCK_EX=2,
            LOCK_NB=4,
            flock=mock.Mock(side_effect=OSError(errno.EIO, "io failure")),
        )
        with mock.patch.object(sys, "platform", "linux"), mock.patch.dict(
            sys.modules, {"fcntl": fake_fcntl}
        ):
            status, val = tray_app._try_acquire_os_lock()
            self.assertEqual(status, "error")
            self.assertIsInstance(val, OSError)

    def test_try_acquire_os_lock_maps_windows_eacces_and_edeadlk_to_locked(self):
        fake_msvcrt = types.SimpleNamespace(
            LK_NBLCK=2,
            locking=mock.Mock(),
        )
        for err_no in (errno.EACCES, errno.EDEADLK):
            fake_msvcrt.locking.side_effect = OSError(err_no, "locked")
            with mock.patch.object(sys, "platform", "win32"), mock.patch.dict(
                sys.modules, {"msvcrt": fake_msvcrt}
            ):
                status, val = tray_app._try_acquire_os_lock()
                self.assertEqual(status, "locked")
                self.assertIsNone(val)

        fake_msvcrt.locking.side_effect = OSError(errno.EIO, "io error")
        with mock.patch.object(sys, "platform", "win32"), mock.patch.dict(
            sys.modules, {"msvcrt": fake_msvcrt}
        ):
            status, val = tray_app._try_acquire_os_lock()
            self.assertEqual(status, "error")
            self.assertIsInstance(val, OSError)

    def test_try_acquire_os_lock_returns_error_on_open_failure(self):
        with mock.patch("builtins.open", side_effect=PermissionError("read-only")):
            status, val = tray_app._try_acquire_os_lock()
            self.assertEqual(status, "error")
            self.assertIsInstance(val, PermissionError)

    def test_acquire_single_instance_lock_error_populates_last_lock_error(self):
        with mock.patch.object(
            tray_app,
            "_try_acquire_os_lock",
            return_value=("error", PermissionError("read-only dir")),
        ):
            result = tray_app.acquire_single_instance_lock(force=False)
            self.assertEqual(result, "error")
            self.assertIsNotNone(tray_app._last_lock_error)
            self.assertIn("read-only dir", tray_app._last_lock_error or "")

    def test_acquire_single_instance_lock_already_running(self):
        with mock.patch.object(
            tray_app, "_try_acquire_os_lock", return_value=("locked", None)
        ):
            result = tray_app.acquire_single_instance_lock(force=False)
            self.assertEqual(result, "already_running")

    def test_acquire_single_instance_lock_force_timeout(self):
        monotonic_values = [0.0, 10.0]
        with mock.patch.object(
            tray_app, "_try_acquire_os_lock", return_value=("locked", None)
        ), mock.patch.object(
            tray_app, "read_recorded_pid_info", return_value=(None, None, None)
        ), mock.patch.object(
            tray_app.time, "monotonic", side_effect=monotonic_values
        ):
            result = tray_app.acquire_single_instance_lock(force=True)
            self.assertEqual(result, "timeout")
            self.assertIn("Timed out", tray_app._last_lock_error or "")

    def test_acquire_single_instance_lock_force_succeeds_after_retry(self):
        fake_handle = mock.Mock()
        with mock.patch.object(
            tray_app,
            "_try_acquire_os_lock",
            side_effect=[("locked", None), ("acquired", fake_handle)],
        ), mock.patch.object(
            tray_app,
            "read_recorded_pid_info",
            return_value=(42424, "/tmp/tray_app.py", "posix:Mon Jan 1 00:00:00 2026"),
        ), mock.patch.object(
            tray_app, "terminate_process", return_value=True
        ) as mock_terminate, mock.patch.object(
            tray_app.time, "sleep"
        ), mock.patch.object(
            tray_app.atexit, "register"
        ):
            result = tray_app.acquire_single_instance_lock(force=True)
            self.assertEqual(result, "acquired")
            mock_terminate.assert_called_once_with(
                42424, "/tmp/tray_app.py", "posix:Mon Jan 1 00:00:00 2026"
            )
            self.assertIs(tray_app._lock_file_handle, fake_handle)
            tray_app._lock_file_handle = None

    def test_acquire_single_instance_lock_force_returns_error_during_retry(self):
        with mock.patch.object(
            tray_app,
            "_try_acquire_os_lock",
            side_effect=[("locked", None), ("error", PermissionError("lock chmod"))],
        ), mock.patch.object(
            tray_app,
            "read_recorded_pid_info",
            return_value=(42424, "/tmp/tray_app.py", None),
        ), mock.patch.object(
            tray_app, "terminate_process", return_value=True
        ), mock.patch.object(
            tray_app.time, "sleep"
        ):
            result = tray_app.acquire_single_instance_lock(force=True)
            self.assertEqual(result, "error")
            self.assertIn("lock chmod", tray_app._last_lock_error or "")

    def test_config_lock_reclaims_reused_pid_on_start_time_mismatch(self):
        with open(tray_app.CONFIG_LOCK_FILE, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "pid": os.getpid(),
                    "token": "dead-writer-token",
                    "startTime": "posix:old-start-time",
                },
                f,
            )

        with mock.patch.object(tray_app, "is_pid_running", return_value=True), mock.patch.object(
            tray_app, "get_process_start_time", return_value="posix:new-reused-start-time"
        ):
            reclaimable, pid, token = tray_app._is_config_lock_reclaimable(
                tray_app.CONFIG_LOCK_FILE, 15.0
            )
            self.assertTrue(reclaimable)
            self.assertEqual(pid, os.getpid())
            self.assertEqual(token, "dead-writer-token")


class TestTrayTimestampParity(unittest.TestCase):
    """Exact same fixtures verified in tests/utils/user-config.test.ts."""

    def test_accepts_valid_iso_timestamps(self):
        accepted = [
            ("2030-04-01T12:00:00Z", datetime(2030, 4, 1, 12, 0, 0, tzinfo=timezone.utc)),
            (
                "2030-04-01T12:30:45.125Z",
                datetime(2030, 4, 1, 12, 30, 45, 125000, tzinfo=timezone.utc),
            ),
            ("2030-04-01 12:15", datetime(2030, 4, 1, 12, 15, 0, tzinfo=timezone.utc)),
            ("2030-04-01T14:00:00+02:00", datetime(2030, 4, 1, 12, 0, 0, tzinfo=timezone.utc)),
            ("2030-04-01T07:00:00-05:00", datetime(2030, 4, 1, 12, 0, 0, tzinfo=timezone.utc)),
            ("2030-04-01t12:00:00z", datetime(2030, 4, 1, 12, 0, 0, tzinfo=timezone.utc)),
        ]
        for raw, expected in accepted:
            self.assertEqual(tray_app.parse_iso_utc(raw), expected, msg=f"Failed for {raw}")

    def test_rejects_ambiguous_or_invalid_timestamps(self):
        rejected = [
            "",
            "   ",
            "2030-04-01",
            "2030-04-01T12",
            "2030-04-01T24:00:00Z",
            "2030-04-01T12:60:00Z",
            "2030-04-01T12:00:60Z",
            "2030-02-29T12:00:00Z",
            "2030-04-01T12:00:00+25:00",
            "2030-04-01T12:00:00+00:60",
            "2030-W14-1",
            "Apr 1 2030 12:00:00 GMT",
        ]
        for raw in rejected:
            self.assertIsNone(tray_app.parse_iso_utc(raw), msg=f"Should reject {raw}")


class TestTrayIdentityAndMenu(unittest.TestCase):
    def test_argv_matches_only_at_script_position(self):
        script = "/opt/local-voice/scripts/tray_app.py"
        self.assertTrue(
            tray_app._argv_matches_tray(["/usr/bin/python3", script, "--force"], script)
        )
        self.assertTrue(
            tray_app._argv_matches_tray(
                ["/usr/bin/python3", "-B", "-u", script, "--ready-file", "/tmp/r"], script
            )
        )
        # Must NOT match when tray_app.py is passed as an argument to another script or module
        self.assertFalse(
            tray_app._argv_matches_tray(
                ["/usr/bin/python3", "/usr/bin/black", script], script
            )
        )
        self.assertFalse(
            tray_app._argv_matches_tray(
                ["/usr/bin/python3", "-m", "black", script], script
            )
        )
        self.assertFalse(
            tray_app._argv_matches_tray(
                ["/usr/bin/python3", "-c", f"open('{script}')"], script
            )
        )

    def test_posix_args_matches_only_at_script_position(self):
        script = "/opt/my app/scripts/tray_app.py"
        comm = "/usr/local/bin/python3"
        self.assertTrue(
            tray_app._posix_args_matches_tray_at_script_position(
                f"{comm} {script} --ready-file /tmp/r", comm, script
            )
        )
        self.assertFalse(
            tray_app._posix_args_matches_tray_at_script_position(
                f"{comm} /usr/bin/ruff format {script}", comm, script
            )
        )

    def test_backend_supports_menu_checks_has_menu_flag(self):
        with mock.patch.object(tray_app.pystray.Icon, "HAS_MENU", False, create=True):
            self.assertFalse(tray_app.backend_supports_menu())
        with mock.patch.object(tray_app.pystray.Icon, "HAS_MENU", True, create=True):
            self.assertTrue(tray_app.backend_supports_menu())

    def test_config_display_snapshot_detects_volume_voice_and_snooze_edits(self):
        base = {"quietMode": False, "quietUntil": None, "volume": 50, "useMaleVoice": None}
        vol_changed = {**base, "volume": 25}
        voice_changed = {**base, "useMaleVoice": True}
        snooze_a = {**base, "quietUntil": "2035-01-01T12:00:00Z"}
        snooze_b = {**base, "quietUntil": "2035-01-01T13:00:00Z"}

        self.assertNotEqual(
            tray_app._config_display_snapshot(base),
            tray_app._config_display_snapshot(vol_changed),
        )
        self.assertNotEqual(
            tray_app._config_display_snapshot(base),
            tray_app._config_display_snapshot(voice_changed),
        )
        self.assertNotEqual(
            tray_app._config_display_snapshot(snooze_a),
            tray_app._config_display_snapshot(snooze_b),
        )


if __name__ == "__main__":
    unittest.main()
