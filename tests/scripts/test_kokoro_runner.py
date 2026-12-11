"""Unit tests for scripts/kokoro_runner.py voice blending and parsing."""

from __future__ import annotations

import importlib.util
import os
import unittest


def _load_kokoro_runner():
    script_path = os.path.abspath(
        os.path.join(os.path.dirname(__file__), "../../scripts/kokoro_runner.py")
    )
    spec = importlib.util.spec_from_file_location("kokoro_runner_under_test", script_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


kokoro_runner = _load_kokoro_runner()


class _FakeStyle:
    """Lightweight vector supporting scalar multiply and add without requiring numpy."""

    def __init__(self, values):
        self.values = list(values)

    def __mul__(self, scalar):
        return _FakeStyle([v * scalar for v in self.values])

    def __add__(self, other):
        return _FakeStyle([a + b for a, b in zip(self.values, other.values)])


class _FakeKokoro:
    def __init__(self, styles):
        self._styles = styles

    def get_voice_style(self, name):
        if name not in self._styles:
            raise KeyError(name)
        return self._styles[name]


class TestKokoroVoiceBlending(unittest.TestCase):
    def test_single_voice_returns_plain_name(self):
        self.assertIsNone(kokoro_runner.parse_voice_blend("af_sarah"))
        kokoro = _FakeKokoro({"af_sarah": _FakeStyle([1.0, 0.0])})
        self.assertEqual(
            kokoro_runner.resolve_voice_argument(kokoro, "af_sarah"), "af_sarah"
        )

    def test_weighted_blend_normalizes_and_computes_weighted_style(self):
        kokoro = _FakeKokoro(
            {
                "af_sarah": _FakeStyle([1.0, 0.0]),
                "am_adam": _FakeStyle([0.0, 1.0]),
            }
        )
        blended = kokoro_runner.resolve_voice_argument(kokoro, "af_sarah:60,am_adam:40")
        self.assertIsInstance(blended, _FakeStyle)
        self.assertAlmostEqual(blended.values[0], 0.6)
        self.assertAlmostEqual(blended.values[1], 0.4)

    def test_equal_blend_without_weights_averages_voices(self):
        kokoro = _FakeKokoro(
            {
                "af_sarah": _FakeStyle([2.0, 0.0]),
                "am_adam": _FakeStyle([0.0, 4.0]),
            }
        )
        blended = kokoro_runner.resolve_voice_argument(kokoro, "af_sarah,am_adam")
        self.assertAlmostEqual(blended.values[0], 1.0)
        self.assertAlmostEqual(blended.values[1], 2.0)

    def test_rejects_invalid_blend_weights_and_unknown_voices(self):
        kokoro = _FakeKokoro({"af_sarah": _FakeStyle([1.0, 0.0])})
        for invalid in ("", "af_sarah:0,am_adam:1", "af_sarah:-5,am_adam:10", "af_sarah:nan,am_adam:1", "af_sarah:,am_adam:1"):
            with self.assertRaises(ValueError):
                kokoro_runner.parse_voice_blend(invalid)

        with self.assertRaises(ValueError):
            kokoro_runner.resolve_voice_argument(kokoro, "af_sarah:60,unknown_voice:40")


if __name__ == "__main__":
    unittest.main()
