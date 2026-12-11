#!/usr/bin/env python3
"""
Kokoro TTS Runner Script

This script provides a simple command-line interface to the Kokoro TTS system.
It handles text input (via stdin or --text), supports single voices and weighted
voice blends, generates speech using the Kokoro ONNX model, and outputs a WAV file.

Usage:
    python kokoro_runner.py --text-stdin --output output.wav [options]
    python kokoro_runner.py --text "Your text here" --output output.wav [options]
"""

import argparse
import math
import os
import platform
import sys
import traceback
from pathlib import Path

# Configuration constants
DEFAULT_SPEED = 1.0
DEFAULT_LANGUAGE = "en-us"
DEFAULT_VOICE = "af_sarah"
DEFAULT_MODEL_PATH = "kokoro-v1.0.onnx"
DEFAULT_VOICES_PATH = "voices-v1.0.bin"


def check_required_files(model_path, voices_path):
    """Check if required model files exist."""
    missing = []
    if not os.path.exists(model_path):
        missing.append(f"Model file: {model_path}")
    if not os.path.exists(voices_path):
        missing.append(f"Voices file: {voices_path}")

    if missing:
        print("Error: Required files are missing:", file=sys.stderr)
        for item in missing:
            print(f"  - {item}", file=sys.stderr)
        print("\nDownload from:", file=sys.stderr)
        print("  https://github.com/nazdridoy/kokoro-tts/releases/download/v1.0.0/kokoro-v1.0.onnx", file=sys.stderr)
        print("  https://github.com/nazdridoy/kokoro-tts/releases/download/v1.0.0/voices-v1.0.bin", file=sys.stderr)
        sys.exit(1)


def parse_voice_blend(voice_spec):
    """
    Parse a Kokoro voice specification into either:
      - None (when voice_spec is a single plain voice name without blending syntax)
      - list[(voice_name, normalized_weight)] when voice blending syntax is used
        (e.g. "af_sarah:60,am_adam:40" or "af_sarah,am_adam").
    Raises ValueError on malformed blend syntax or non-positive/non-finite weights.
    """
    if not isinstance(voice_spec, str) or not voice_spec.strip():
        raise ValueError("Voice specification must be a non-empty string")

    spec = voice_spec.strip()
    if "," not in spec and ":" not in spec:
        return None

    parts = [part.strip() for part in spec.split(",")]
    if any(not part for part in parts):
        raise ValueError(f"Invalid voice blend specification: '{voice_spec}'")

    entries = []
    for part in parts:
        if ":" in part:
            tokens = part.split(":")
            if len(tokens) != 2:
                raise ValueError(f"Invalid voice blend entry: '{part}'")
            name, raw_weight = tokens[0].strip(), tokens[1].strip()
            if not name:
                raise ValueError(f"Missing voice name in blend entry: '{part}'")
            try:
                weight = float(raw_weight)
            except ValueError as exc:
                raise ValueError(
                    f"Invalid weight '{raw_weight}' for voice '{name}'"
                ) from exc
            if not math.isfinite(weight) or weight <= 0:
                raise ValueError(
                    f"Weight for voice '{name}' must be a finite positive number"
                )
            entries.append((name, weight))
        else:
            entries.append((part, 1.0))

    total_weight = sum(weight for _, weight in entries)
    if total_weight <= 0 or not math.isfinite(total_weight):
        raise ValueError(f"Invalid total weight in voice blend: '{voice_spec}'")

    return [(name, weight / total_weight) for name, weight in entries]


def resolve_voice_argument(kokoro, voice_spec):
    """
    Resolve a single voice name or weighted blend syntax into an argument
    accepted by kokoro.create(..., voice=...).

    For blends (e.g., "af_sarah:60,am_adam:40"), resolves each component voice
    style via kokoro.get_voice_style() and returns the weighted numpy blend.
    """
    blend_entries = parse_voice_blend(voice_spec)
    if blend_entries is None:
        return voice_spec.strip()

    blended = None
    for name, normalized_weight in blend_entries:
        try:
            style = kokoro.get_voice_style(name)
        except Exception as exc:
            raise ValueError(
                f"Unknown or unavailable Kokoro voice '{name}' in blend '{voice_spec}': {exc}"
            ) from exc
        weighted = style * normalized_weight
        blended = weighted if blended is None else (blended + weighted)

    return blended


def _tighten_output_permissions(output_path):
    if platform.system() != "Windows":
        try:
            os.chmod(output_path, 0o600)
        except OSError:
            pass


def main():
    """Main entry point for the script"""
    parser = argparse.ArgumentParser(
        description="Kokoro TTS Generator",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  python kokoro_runner.py --text "Hello world" --output hello.wav
  python kokoro_runner.py --text-stdin --output voice.wav --voice af_alloy
  python kokoro_runner.py --text "Blended" --output blend.wav --voice af_sarah:60,am_adam:40
        """
    )

    parser.add_argument("--text", type=str, help="Text to convert to speech")
    parser.add_argument("--text-stdin", action="store_true",
                        help="Read text to convert to speech from stdin (UTF-8)")
    parser.add_argument("--output", required=True, type=str,
                        help="Output WAV file path")

    parser.add_argument("--speed", type=float, default=DEFAULT_SPEED,
                        help=f"Speech speed (0.5-2.0, default: {DEFAULT_SPEED})")
    parser.add_argument("--lang", type=str, default=DEFAULT_LANGUAGE,
                        help=f"Language code (default: {DEFAULT_LANGUAGE})")
    parser.add_argument("--voice", type=str, default=DEFAULT_VOICE,
                        help=f"Voice name or blend (default: {DEFAULT_VOICE})")

    parser.add_argument("--model", type=str, default=DEFAULT_MODEL_PATH,
                        help=f"Path to kokoro ONNX model (default: {DEFAULT_MODEL_PATH})")
    parser.add_argument("--voices", type=str, default=DEFAULT_VOICES_PATH,
                        help=f"Path to voices bin file (default: {DEFAULT_VOICES_PATH})")

    args = parser.parse_args()

    if args.text_stdin:
        text = sys.stdin.read()
    elif args.text is not None:
        text = args.text
    else:
        parser.error("Either --text or --text-stdin must be provided")

    if not text or not text.strip():
        print("Error: Text cannot be empty", file=sys.stderr)
        sys.exit(1)

    if args.speed < 0.5 or args.speed > 2.0:
        print("Error: Speed must be between 0.5 and 2.0", file=sys.stderr)
        sys.exit(1)

    try:
        from kokoro_onnx import Kokoro
        import soundfile as sf
    except ImportError as e:
        print(f"Error: Required dependency not found: {e}", file=sys.stderr)
        print("Please install required packages:", file=sys.stderr)
        print("  pip install kokoro-onnx soundfile numpy", file=sys.stderr)
        sys.exit(1)

    check_required_files(args.model, args.voices)

    try:
        print("[MAIN] Initializing Kokoro TTS...", file=sys.stderr)
        kokoro = Kokoro(args.model, args.voices)

        resolved_voice = resolve_voice_argument(kokoro, args.voice)

        print(f"[MAIN] Generating speech ({len(text)} chars)", file=sys.stderr)
        print(f"[MAIN] Language: {args.lang}, Voice: {args.voice}, Speed: {args.speed}", file=sys.stderr)

        samples, sample_rate = kokoro.create(
            text=text,
            voice=resolved_voice,
            speed=args.speed,
            lang=args.lang
        )

        if samples is None or len(samples) == 0:
            print("Error: No audio generated", file=sys.stderr)
            sys.exit(1)

        output_path = Path(args.output)
        if output_path.is_symlink():
            raise ValueError("Destination path is a symlink; refusing to overwrite")
        output_path.parent.mkdir(parents=True, exist_ok=True)

        sf.write(args.output, samples, sample_rate)
        _tighten_output_permissions(args.output)

        duration = len(samples) / sample_rate
        print(f"[MAIN] Success! Duration: {duration:.2f}s, Sample rate: {sample_rate}Hz", file=sys.stderr)

    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        traceback.print_exc(file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
