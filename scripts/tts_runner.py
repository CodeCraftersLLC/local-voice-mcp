import argparse
import glob
import logging
import os
import platform
import shutil
import sys
import tempfile

# Set up logging
logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(levelname)s - %(message)s')
logger = logging.getLogger(__name__)


def detect_backend():
    """
    Auto-detect the optimal backend based on available hardware.

    Priority:
    1. MLX (Apple Silicon with mlx-audio installed)
    2. CUDA (NVIDIA GPU)
    3. MPS (Apple Silicon without MLX - fallback to PyTorch MPS)
    4. CPU (fallback)
    """
    # Check for Apple Silicon with MLX
    if platform.system() == "Darwin" and platform.machine() in ("arm64", "aarch64"):
        try:
            import mlx.core  # noqa: F401
            import mlx_audio  # noqa: F401
            logger.info("MLX detected - using mlx-audio backend for Apple Silicon")
            return "mlx"
        except ImportError as e:
            logger.info(f"MLX or mlx_audio not installed ({e}), checking for PyTorch MPS")

    # Import torch for CUDA/MPS/CPU detection
    try:
        import torch
    except ImportError:
        logger.error(
            "PyTorch is not installed. PyTorch is required for CUDA, MPS, and CPU backends. "
            "Please install PyTorch or mlx-audio (for Apple Silicon) to use this TTS script."
        )
        raise RuntimeError("PyTorch is required but not installed. Install with: pip install torch torchaudio")

    # Check for CUDA
    if torch.cuda.is_available():
        logger.info("CUDA detected - using PyTorch CUDA backend")
        return "cuda"

    # Check for MPS (Apple Silicon without MLX)
    if hasattr(torch.backends, 'mps') and torch.backends.mps.is_available():
        logger.info("MPS detected - using PyTorch MPS backend")
        return "mps"

    logger.info("No GPU detected - using CPU backend (this will be slow)")
    return "cpu"


def check_environment():
    """Verify that the selected Chatterbox backend and its required imports are available."""
    backend = detect_backend()
    if backend == "mlx":
        try:
            from mlx_audio.tts.generate import generate_audio  # noqa: F401
        except ImportError as exc:
            raise RuntimeError(
                f"mlx-audio TTS generator import failed ({exc}). Install with: pip install mlx-audio"
            ) from exc
    else:
        try:
            import torchaudio  # noqa: F401
        except ImportError as exc:
            raise RuntimeError(
                f"torchaudio is required for PyTorch backend ({exc}). Install with: pip install torchaudio"
            ) from exc
        try:
            from chatterbox.tts_turbo import ChatterboxTurboTTS  # noqa: F401
        except ImportError as exc:
            raise RuntimeError(
                f"chatterbox-tts is required for PyTorch backend ({exc}). Install with: pip install chatterbox-tts"
            ) from exc
    return backend


def _tighten_output_permissions(output_path):
    if platform.system() != "Windows":
        try:
            os.chmod(output_path, 0o600)
        except OSError:
            pass


def generate_with_mlx(text, output_path, ref_audio=None):
    """Generate audio using MLX backend (Apple Silicon optimized).

    Note: Security validation of output_path is performed by validate_output_path()
    in main() before this function is called.
    """
    from mlx_audio.tts.generate import generate_audio

    logger.info("Generating audio with MLX backend (chatterbox-turbo-6bit)")

    # Convert to absolute path before any directory changes to avoid path issues
    output_path = os.path.abspath(output_path)

    # Re-validate the absolute path to prevent path traversal attacks
    validate_output_path(output_path)

    output_dir = os.path.dirname(output_path)
    output_basename = os.path.basename(output_path).replace(".wav", "")

    original_cwd = os.getcwd()

    system_temp = tempfile.gettempdir()
    safe_work_dir = tempfile.mkdtemp(prefix="mlx_audio_", dir=system_temp)

    try:
        os.chdir(safe_work_dir)

        if output_dir:
            os.makedirs(output_dir, exist_ok=True)

        generate_audio(
            text=text,
            model="mlx-community/chatterbox-turbo-6bit",
            ref_audio=ref_audio,
            file_prefix=output_basename,
            audio_format="wav",
            join_audio=True,
            verbose=False,
        )

        generated_files = glob.glob(f"{output_basename}*.wav")

        if not generated_files:
            raise FileNotFoundError(
                f"MLX audio output not found with prefix '{output_basename}' in {safe_work_dir}"
            )

        generated_file = generated_files[0]
        src_abs = os.path.join(safe_work_dir, generated_file)

        if os.path.exists(output_path) and os.path.islink(output_path):
            raise ValueError("Destination path is a symlink; refusing to overwrite")

        if os.path.abspath(src_abs) != os.path.abspath(output_path):
            shutil.move(src_abs, output_path)
            logger.info(f"Moved output from {generated_file} to {output_path}")
        else:
            logger.info(f"Output file already at correct location: {output_path}")

        _tighten_output_permissions(output_path)

    finally:
        os.chdir(original_cwd)
        try:
            shutil.rmtree(safe_work_dir)
        except Exception as e:
            logger.warning(f"Failed to clean up temp directory {safe_work_dir}: {e}")


def generate_with_pytorch(text, output_path, ref_audio=None, device="cuda"):
    """Generate audio using PyTorch backend (CUDA/MPS/CPU)."""
    import torch
    import torchaudio as ta
    from chatterbox.tts_turbo import ChatterboxTurboTTS

    logger.info(f"Generating audio with PyTorch backend on device: {device}")

    original_torch_load = torch.load

    def patched_load(*args, **kwargs):
        if 'map_location' not in kwargs:
            kwargs['map_location'] = torch.device(device)
        return original_torch_load(*args, **kwargs)

    torch.load = patched_load

    try:
        logger.info('Initializing ChatterboxTurbo TTS')
        model = ChatterboxTurboTTS.from_pretrained(device=device)

        logger.info('Generating speech...')
        wav = model.generate(text, audio_prompt_path=ref_audio)
        logger.info('Speech generation complete')

        if wav.dim() == 1:
            wav = wav.unsqueeze(0)

        if os.path.exists(output_path) and os.path.islink(output_path):
            raise ValueError("Destination path is a symlink; refusing to overwrite")

        logger.info(f'Saving audio to {output_path}')
        ta.save(output_path, wav, model.sr)
        _tighten_output_permissions(output_path)
        logger.info('Audio saved successfully')
    finally:
        torch.load = original_torch_load


def validate_output_path(output_path):
    """Validate that output path is within an allowed temporary or configured output directory."""
    allowed_dirs = [os.path.realpath(tempfile.gettempdir())]

    for env_var in ("CHATTERBOX_OUTPUT_DIR", "TTS_OUTPUT_DIR"):
        configured = os.environ.get(env_var, "").strip()
        if configured:
            allowed_dirs.append(os.path.realpath(configured))

    if os.path.exists(output_path) and os.path.islink(output_path):
        raise ValueError("Output path cannot be a symlink")

    output_real = os.path.realpath(output_path)

    is_valid = False
    matched_dir = None
    for allowed_dir in allowed_dirs:
        if output_real.startswith(allowed_dir + os.sep) or output_real == allowed_dir:
            is_valid = True
            matched_dir = allowed_dir
            break
        try:
            if os.path.commonpath([output_real, allowed_dir]) == allowed_dir:
                is_valid = True
                matched_dir = allowed_dir
                break
        except ValueError:
            continue

    if not is_valid:
        logger.error(f"Output path {output_path} is not within any allowed output directory")
        raise ValueError("Invalid output path")

    if matched_dir:
        rel_path = os.path.relpath(output_real, matched_dir)
        if not rel_path.startswith(".."):
            current = matched_dir
            for part in rel_path.split(os.sep):
                if not part or part == ".":
                    continue
                current = os.path.join(current, part)
                if os.path.exists(current) and os.path.islink(current):
                    logger.error(f"Path component {current} is a symlink, which is not allowed")
                    raise ValueError(f"Path contains symlinked component: {current}")


def main():
    parser = argparse.ArgumentParser(description='Chatterbox Turbo TTS Command Line')
    parser.add_argument('--check-env', action='store_true', help='Check backend dependencies and exit')
    parser.add_argument('--text', type=str, help='Text to synthesize')
    parser.add_argument('--text-stdin', action='store_true', help='Read text to synthesize from stdin (UTF-8)')
    parser.add_argument('--output', type=str, help='Output WAV file path')
    parser.add_argument('--reference_audio', type=str, help='Path to reference audio for voice cloning')

    args = parser.parse_args()

    if args.check_env:
        try:
            backend = check_environment()
            print(f"OK:{backend}")
            sys.exit(0)
        except Exception as exc:
            print(f"Environment check failed: {exc}", file=sys.stderr)
            sys.exit(1)

    if not args.output:
        parser.error("--output is required unless --check-env is specified")

    if args.text_stdin:
        text = sys.stdin.read()
    elif args.text is not None:
        text = args.text
    else:
        parser.error("Either --text or --text-stdin must be provided")

    if not text or not text.strip():
        logger.error("Input text cannot be empty")
        sys.exit(1)

    try:
        validate_output_path(args.output)
        logger.info(f"Starting synthesis ({len(text)} chars)")

        backend = detect_backend()

        if backend == "mlx":
            generate_with_mlx(
                text=text,
                output_path=args.output,
                ref_audio=args.reference_audio
            )
        else:
            generate_with_pytorch(
                text=text,
                output_path=args.output,
                ref_audio=args.reference_audio,
                device=backend
            )

        logger.info('TTS synthesis completed successfully')

    except Exception as e:
        logger.error(f'Error in TTS synthesis: {str(e)}')
        sys.exit(1)


if __name__ == '__main__':
    main()
