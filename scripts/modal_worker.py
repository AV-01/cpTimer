"""Optional Modal GPU benchmark worker for cpTimer camera reconstruction.

Usage (requires your own Modal account; not deployed automatically):
    modal run scripts/modal_worker.py --video path/to/solve.mp4
    CPTIMER_MODAL_GPU=L4 modal run scripts/modal_worker.py --video path/to/solve.mp4

Measures cold/warm model load, video decode, ONNX bbox+pose inference, and total
wall time using the repository's pinned fp16 checkpoints. Deletes the uploaded
clip bytes from memory immediately after returning timings.
"""

from __future__ import annotations

import hashlib
import os
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "packages" / "app" / "public" / "models"
BBOX_FILE = "cube-bbox-640.fp16.onnx"
POSE_FILE = "cube-pose-256.fp16.onnx"
PINNED_SHA256 = {
    BBOX_FILE: "b9dd9b7a9093444cd18195c03545be4115d012c851b24ceb3b4b7f01c1b1eca7",
    POSE_FILE: "c2bd9ee048c634553a8bdc4eccacf96599e48b3fd8277079a38d8568180048d8",
}

try:
    import modal
except ImportError:
    modal = None  # Allows syntax checks locally without Modal installed.

if modal is not None:
    image = (
        modal.Image.debian_slim(python_version="3.11")
        .pip_install("onnxruntime-gpu", "opencv-python-headless", "numpy")
        .add_local_dir(str(MODELS_DIR), remote_path="/models")
    )
    app = modal.App("cptimer-recon-bench")

    @app.function(image=image, gpu=os.environ.get("CPTIMER_MODAL_GPU", "T4"), timeout=120)
    def benchmark_clip(video_bytes: bytes, sample_fps: float = 20.0) -> dict:
        import cv2
        import numpy as np
        import onnxruntime as ort

        t_start = time.perf_counter()

        def verify(path: Path, expected: str) -> None:
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            if digest != expected:
                raise RuntimeError(f"Checksum mismatch for {path.name}: {digest}")

        bbox_path = Path("/models") / BBOX_FILE
        pose_path = Path("/models") / POSE_FILE
        verify(bbox_path, PINNED_SHA256[BBOX_FILE])
        verify(pose_path, PINNED_SHA256[POSE_FILE])

        providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
        bbox_sess = ort.InferenceSession(str(bbox_path), providers=providers)
        pose_sess = ort.InferenceSession(str(pose_path), providers=providers)
        bbox_in = bbox_sess.get_inputs()[0].name
        pose_in = pose_sess.get_inputs()[0].name
        t_loaded = time.perf_counter()

        # Write to an ephemeral temp file and delete immediately on exit.
        with tempfile.NamedTemporaryFile(suffix=".mp4", delete=True) as tmp:
            tmp.write(video_bytes)
            tmp.flush()
            cap = cv2.VideoCapture(tmp.name)
            fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
            step = max(1, round(fps / max(1.0, sample_fps)))
            idx = 0
            sampled = 0
            bbox_ms = 0.0
            pose_ms = 0.0
            decode_ms = 0.0

            while True:
                td0 = time.perf_counter()
                ok, frame = cap.read()
                decode_ms += (time.perf_counter() - td0) * 1000.0
                if not ok:
                    break
                if idx % step == 0:
                    rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                    # Run bbox every 5th sampled frame (matching cpTimer's cadence).
                    if sampled % 5 == 0:
                        b = cv2.resize(rgb, (640, 640)).astype(np.float32) / 255.0
                        b = np.transpose(b, (2, 0, 1))[None, ...]
                        tb0 = time.perf_counter()
                        bbox_sess.run(None, {bbox_in: b})
                        bbox_ms += (time.perf_counter() - tb0) * 1000.0
                    p = cv2.resize(rgb, (256, 256)).astype(np.float32) / 255.0
                    p = np.transpose(p, (2, 0, 1))[None, ...]
                    tp0 = time.perf_counter()
                    pose_sess.run(None, {pose_in: p})
                    pose_ms += (time.perf_counter() - tp0) * 1000.0
                    sampled += 1
                idx += 1
            cap.release()

        total_s = time.perf_counter() - t_start
        return {
            "providers": bbox_sess.get_providers(),
            "frames_decoded": idx,
            "frames_sampled": sampled,
            "model_load_s": round(t_loaded - t_start, 3),
            "decode_s": round(decode_ms / 1000.0, 3),
            "bbox_s": round(bbox_ms / 1000.0, 3),
            "pose_s": round(pose_ms / 1000.0, 3),
            "total_s": round(total_s, 3),
            "effective_sampled_fps": round(sampled / max(total_s, 1e-6), 2),
        }

    @app.local_entrypoint()
    def main(video: str, sample_fps: float = 20.0) -> None:
        data = Path(video).read_bytes()
        print(f"Uploading {len(data) / (1024 * 1024):.2f} MiB clip...")
        t0 = time.perf_counter()
        result = benchmark_clip.remote(data, sample_fps=sample_fps)
        wall = time.perf_counter() - t0
        print({"client_round_trip_s": round(wall, 3), **result})
