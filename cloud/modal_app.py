"""Deployable Modal service for cpTimer — Split CPU gateway + T4 GPU vision engine.

Cost architecture:
  - `api` (CPU-only, 0.5 core, 1 GiB RAM): handles HTTP upload, OpenCV decode,
    C++17 observation fitting/decoding (`cptimer_cloud`), and C++17 CFOP review (`cfop`).
    NEVER holds a GPU open during slow mobile uploads or C++ search.
  - `GpuVision` (NVIDIA T4, 0.5 core, 2 GiB RAM, scaledown_window=15): runs ONLY
    `cube-bbox-640.fp16.onnx` and `cube-pose-256.fp16.onnx` on CUDA for ~1-4 s/solve,
    then scales down to $0 idle.

Deploy:
    modal deploy cloud/modal_app.py
"""

import hashlib
import hmac
import json
import os
import struct
import subprocess
import tempfile
import time
from pathlib import Path

try:
    from fastapi import FastAPI, HTTPException, Request
    from fastapi.middleware.cors import CORSMiddleware
except ImportError:
    FastAPI = HTTPException = Request = CORSMiddleware = None

MODELS_DIR = Path("/models")
CLOUD_BIN = Path("/opt/cptimer/cptimer_cloud")
CFOP_BIN = Path("/opt/cptimer/cfop")

BBOX_FILE = "cube-bbox-640.fp16.onnx"
POSE_FILE = "cube-pose-256.fp16.onnx"
PINNED_SHA256 = {
    BBOX_FILE: "b9dd9b7a9093444cd18195c03545be4115d012c851b24ceb3b4b7f01c1b1eca7",
    POSE_FILE: "c2bd9ee048c634553a8bdc4eccacf96599e48b3fd8277079a38d8568180048d8",
}

MAX_UPLOAD_BYTES = 64 * 1024 * 1024
BBOX_SCORE_THRESHOLD = 0.42
BBOX_NMS_IOU = 0.44
BBOX_MAX_KEEP = 20
POSE_CROP_PAD = 0.26
VALID_FACES = set("URFDLB")

# Modal Starter published list rates (USD per second).
RATE_T4_GPU_S = 0.000150
RATE_CPU_CORE_S = 0.0000131
RATE_RAM_GIB_S = 0.00000222

CPU_CORES = 0.5
CPU_RAM_GIB = 1.0
GPU_CORES = 0.5
GPU_RAM_GIB = 2.0
TAIL_WINDOW_S = 5
MAX_PACK_FRAMES = 1800

RATE_CPU_CONTAINER_S = CPU_CORES * RATE_CPU_CORE_S + CPU_RAM_GIB * RATE_RAM_GIB_S
RATE_GPU_CONTAINER_S = RATE_T4_GPU_S + GPU_CORES * RATE_CPU_CORE_S + GPU_RAM_GIB * RATE_RAM_GIB_S

REPO_ROOT = Path(__file__).resolve().parent.parent


def _round_even(v: float) -> int:
    n = int(round(v))
    return n if n % 2 == 0 else n + 1


def _letterbox_rgb(rgb, edge: int):
    import cv2
    import numpy as np

    h, w = rgb.shape[:2]
    scale = min(edge / w, edge / h)
    nw = max(1, int(round(w * scale)))
    nh = max(1, int(round(h * scale)))
    pad_x = (edge - nw) / 2.0
    pad_y = (edge - nh) / 2.0
    resized = cv2.resize(rgb, (nw, nh), interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR)
    canvas = np.full((edge, edge, 3), 114, dtype=np.uint8)
    x0 = int(round(pad_x))
    y0 = int(round(pad_y))
    canvas[y0 : y0 + nh, x0 : x0 + nw] = resized
    tensor = np.transpose(canvas.astype(np.float32) / 255.0, (2, 0, 1))[None, ...]
    return tensor, (scale, float(x0), float(y0), w, h)


def _iou(a, b) -> float:
    ix0 = max(a[0], b[0])
    iy0 = max(a[1], b[1])
    ix1 = min(a[2], b[2])
    iy1 = min(a[3], b[3])
    iw = max(0.0, ix1 - ix0)
    ih = max(0.0, iy1 - iy0)
    inter = iw * ih
    if inter <= 0.0:
        return 0.0
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0.0 else 0.0


def _read_cube_boxes(data, transform):
    import numpy as np

    scale, pad_x, pad_y, img_w, img_h = transform
    arr = np.asarray(data, dtype=np.float32)
    if arr.ndim == 3:
        arr = arr[0]
    if arr.shape[0] != 5:
        return []
    cx, cy, bw, bh, score = arr[0], arr[1], arr[2], arr[3], arr[4]
    mask = (score >= BBOX_SCORE_THRESHOLD) & (bw > 0) & (bh > 0) & np.isfinite(score)
    idxs = np.nonzero(mask)[0]
    if idxs.size == 0:
        return []
    order = idxs[np.argsort(-score[idxs])]
    kept = []
    for i in order:
        x0 = float(cx[i] - bw[i] * 0.5)
        y0 = float(cy[i] - bh[i] * 0.5)
        x1 = float(cx[i] + bw[i] * 0.5)
        y1 = float(cy[i] + bh[i] * 0.5)
        box = (x0, y0, x1, y1)
        if any(_iou(box, prev[0]) > BBOX_NMS_IOU for prev in kept):
            continue
        kept.append((box, float(score[i])))
        if len(kept) >= BBOX_MAX_KEEP:
            break
    out = []
    for (x0, y0, x1, y1), sc in kept:
        l = max(0, int(round((x0 - pad_x) / scale)))
        t = max(0, int(round((y0 - pad_y) / scale)))
        r = min(img_w, int(round((x1 - pad_x) / scale)))
        b = min(img_h, int(round((y1 - pad_y) / scale)))
        if r - l >= 12 and b - t >= 12:
            out.append(((l, t, r, b), sc))
    return out


def _choose_box(boxes, prev_box):
    if not boxes:
        return None
    if prev_box is None:
        return boxes[0][0]
    px = (prev_box[0] + prev_box[2]) * 0.5
    py = (prev_box[1] + prev_box[3]) * 0.5
    pw = max(1.0, prev_box[2] - prev_box[0])
    ph = max(1.0, prev_box[3] - prev_box[1])
    best_rect = boxes[0][0]
    best_val = -1e9
    for rect, sc in boxes:
        cx = (rect[0] + rect[2]) * 0.5
        cy = (rect[1] + rect[3]) * 0.5
        dist = ((cx - px) ** 2 + (cy - py) ** 2) ** 0.5
        linked = dist < max(pw, ph) * 0.8
        val = sc + (0.15 if linked else 0.0)
        if val > best_val:
            best_val = val
            best_rect = rect
    return best_rect


def _padded_crop(rgb, box):
    h, w = rgb.shape[:2]
    x0, y0, x1, y1 = box
    dx = _round_even((x1 - x0) * POSE_CROP_PAD)
    dy = _round_even((y1 - y0) * POSE_CROP_PAD)
    left = max(0, x0 - dx)
    top = max(0, y0 - dy)
    right = min(w, x1 + dx)
    bottom = min(h, y1 + dy)
    if right <= left or bottom <= top:
        return None
    return rgb[top:bottom, left:right], (float(left), float(top))


def _verify_model(path: Path, expected_sha256: str) -> None:
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != expected_sha256:
        raise RuntimeError(f"Checksum mismatch for {path.name}: {digest}")


def _check_auth(authorization: str | None) -> bool:
    expected = os.environ.get("CPTIMER_API_TOKEN", "").strip()
    if not expected:
        return True
    if not authorization or not authorization.startswith("Bearer "):
        return False
    return hmac.compare_digest(authorization[7:].strip(), expected)


def _run_cfop(state: str, moves: str, cross: str, two_look: bool) -> dict:
    if len(state) != 54 or any(c not in VALID_FACES for c in state):
        raise ValueError("Invalid 54-facelet state.")
    if cross not in VALID_FACES:
        raise ValueError("Invalid cross face.")
    if len(moves) > 8192:
        raise ValueError("Move string too long.")
    cmd = [str(CFOP_BIN), "--state", state, "--actual", moves, "--cross", cross]
    if two_look:
        cmd.append("--two-look")
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=8, check=False)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or "CFOP engine failed.")
    return json.loads(proc.stdout)


def _estimate_cost(cpu_total_s: float, gpu_active_s: float) -> dict:
    active_cpu_usd = cpu_total_s * RATE_CPU_CONTAINER_S
    active_gpu_usd = gpu_active_s * RATE_GPU_CONTAINER_S
    active_total_usd = active_cpu_usd + active_gpu_usd
    # Upper-bound if this solve triggers a cold container with no follow-up solves.
    tail_rate = RATE_CPU_CONTAINER_S + (RATE_GPU_CONTAINER_S if gpu_active_s > 0 else 0.0)
    tail_usd = TAIL_WINDOW_S * tail_rate
    return {
        "activeCpuUsd": round(active_cpu_usd, 6),
        "activeGpuUsd": round(active_gpu_usd, 6),
        "activeTotalUsd": round(active_total_usd, 6),
        "withScaledownTailUsd": round(active_total_usd + tail_usd, 6),
        "tailWindowS": TAIL_WINDOW_S,
        "cpuSeconds": round(cpu_total_s, 3),
        "gpuSeconds": round(gpu_active_s, 3),
        "note": "Estimated from Modal Starter list rates (T4 $0.000150/s, CPU $0.0000131/core-s, RAM $0.00000222/GiB-s).",
    }


def _unpack_frames_pack(data: bytes):
    """Unpack client-trimmed binary JPEG frames: <I count, then count * (<dI t_ms, len + jpeg bytes)."""
    if len(data) < 4:
        raise ValueError("Invalid framesPack: truncated header.")
    (count,) = struct.unpack_from("<I", data, 0)
    if count == 0:
        raise ValueError("Invalid framesPack: no frames.")
    if count > MAX_PACK_FRAMES:
        raise ValueError(f"Invalid framesPack: too many frames ({count} > {MAX_PACK_FRAMES}).")
    offset = 4
    frames = []
    for _ in range(count):
        if offset + 12 > len(data):
            raise ValueError("Invalid framesPack: truncated frame header.")
        t_ms, length = struct.unpack_from("<dI", data, offset)
        offset += 12
        if length == 0 or offset + length > len(data):
            raise ValueError("Invalid framesPack: invalid frame length.")
        if t_ms < 0 or t_ms != t_ms:
            raise ValueError("Invalid framesPack: invalid timestamp.")
        frames.append((float(t_ms), data[offset : offset + length]))
        offset += length
    if offset != len(data):
        raise ValueError("Invalid framesPack: trailing bytes.")
    return frames


def _decode_frames_to_jpegs(raw_bytes: bytes, suffix: str, start_ms: float, stop_ms: float, sample_fps: float):
    """Run on the cheap CPU gateway: extract <=720px solve-window frames as JPEG bytes."""
    import cv2

    window_start = max(0.0, start_ms - 350.0)
    window_end = stop_ms + 1000.0 if stop_ms > 0 else 1e12
    clamped_fps = min(30.0, max(10.0, sample_fps))

    frames = []
    frames_decoded = 0
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=True) as tmp:
        tmp.write(raw_bytes)
        tmp.flush()
        cap = cv2.VideoCapture(tmp.name)
        if not cap.isOpened():
            raise ValueError("Could not decode uploaded video.")
        native_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        if not (1.0 <= native_fps <= 240.0):
            native_fps = 30.0
        step = max(1, round(native_fps / clamped_fps))

        idx = 0
        while True:
            ok, frame_bgr = cap.read()
            if not ok:
                break
            t_ms = cap.get(cv2.CAP_PROP_POS_MSEC)
            if t_ms <= 0.0:
                t_ms = (idx * 1000.0) / native_fps
            idx += 1
            frames_decoded += 1
            if t_ms < window_start:
                continue
            if t_ms > window_end:
                break
            if (idx - 1) % step != 0:
                continue
            h, w = frame_bgr.shape[:2]
            long_side = max(w, h)
            if long_side > 720:
                s = 720.0 / long_side
                frame_bgr = cv2.resize(frame_bgr, (int(round(w * s)), int(round(h * s))), interpolation=cv2.INTER_AREA)
            ok_enc, buf = cv2.imencode(".jpg", frame_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 88])
            if ok_enc:
                frames.append((float(t_ms), buf.tobytes()))
        cap.release()
    return frames, frames_decoded


def _infer_frames_on_gpu(frames: list, bbox_sess, pose_sess):
    """Run bbox (every 5th frame) + pose on CUDA T4, returning binary payload for cptimer_cloud."""
    import cv2
    import numpy as np

    bbox_in = bbox_sess.get_inputs()[0].name
    pose_in = pose_sess.get_inputs()[0].name
    payload = bytearray(struct.pack("<I", len(frames)))
    prev_box = None
    frames_since_detect = 0
    inference_ms = 0.0
    decode_jpg_ms = 0.0

    for i, (t_ms, jpg_bytes) in enumerate(frames):
        td0 = time.perf_counter()
        arr = np.frombuffer(jpg_bytes, dtype=np.uint8)
        frame_bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        decode_jpg_ms += (time.perf_counter() - td0) * 1000.0
        if frame_bgr is None:
            prev_box = None
            payload.extend(struct.pack("<idi5d", i, t_ms, 0, 0.0, 0.0, 1.0, 0.0, 0.0))
            continue
        rgb = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)

        detect = prev_box is None or frames_since_detect >= 4
        chosen = prev_box
        if detect:
            det_in, det_t = _letterbox_rgb(rgb, 640)
            ti0 = time.perf_counter()
            det_out = bbox_sess.run(None, {bbox_in: det_in})[0]
            inference_ms += (time.perf_counter() - ti0) * 1000.0
            boxes = _read_cube_boxes(det_out, det_t)
            chosen = _choose_box(boxes, prev_box)
            frames_since_detect = 0
        else:
            frames_since_detect += 1

        if chosen is None:
            prev_box = None
            payload.extend(struct.pack("<idi5d", i, t_ms, 0, 0.0, 0.0, 1.0, 0.0, 0.0))
            continue

        crop = _padded_crop(rgb, chosen)
        if crop is None:
            prev_box = None
            payload.extend(struct.pack("<idi5d", i, t_ms, 0, 0.0, 0.0, 1.0, 0.0, 0.0))
            continue

        crop_rgb, (crop_x, crop_y) = crop
        pose_in_tensor, (pose_scale, pad_x, pad_y, _, _) = _letterbox_rgb(crop_rgb, 256)
        ti0 = time.perf_counter()
        pose_out = np.asarray(pose_sess.run(None, {pose_in: pose_in_tensor})[0], dtype=np.float32)
        inference_ms += (time.perf_counter() - ti0) * 1000.0
        if pose_out.ndim == 3:
            pose_out = pose_out[0]
        if pose_out.shape[0] != 16:
            prev_box = None
            payload.extend(struct.pack("<idi5d", i, t_ms, 0, 0.0, 0.0, 1.0, 0.0, 0.0))
            continue

        anchors = int(pose_out.shape[1])
        payload.extend(struct.pack("<idi5d", i, t_ms, anchors, crop_x, crop_y, pose_scale, pad_x, pad_y))
        payload.extend(np.ascontiguousarray(pose_out, dtype=np.float32).tobytes())
        prev_box = chosen

    return bytes(payload), inference_ms, decode_jpg_ms


def create_fastapi_app(infer_remote):
    origins_env = os.environ.get("CPTIMER_ALLOWED_ORIGINS", "*").strip()
    allowed_origins = ["*"] if origins_env == "*" else [o.strip() for o in origins_env.split(",") if o.strip()]

    web = FastAPI(title="cpTimer Vision & Analysis Engine", version="2.0.0")
    web.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type"],
    )

    @web.get("/health")
    def health():
        return {
            "ok": True,
            "service": "cptimer-vision-analysis-split",
            "gpu": os.environ.get("CPTIMER_MODAL_GPU", "T4"),
            "authRequired": bool(os.environ.get("CPTIMER_API_TOKEN", "").strip()),
        }

    @web.post("/v1/cfop")
    async def cfop_endpoint(request: Request):
        t0 = time.perf_counter()
        if not _check_auth(request.headers.get("authorization")):
            raise HTTPException(status_code=401, detail="Unauthorized.")
        try:
            body = await request.json()
        except Exception as err:
            raise HTTPException(status_code=400, detail="Invalid JSON body.") from err
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="Expected JSON object.")
        state = body.get("state")
        moves = body.get("moves")
        cross = body.get("cross", "D")
        two_look = bool(body.get("twoLook", False))
        if not isinstance(state, str) or not isinstance(moves, str) or not isinstance(cross, str):
            raise HTTPException(status_code=400, detail="Expected JSON with state, moves, cross, twoLook.")
        try:
            result = _run_cfop(state, moves, cross, two_look)
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err)) from err
        except subprocess.TimeoutExpired as err:
            raise HTTPException(status_code=422, detail="CFOP review timed out.") from err
        except Exception as err:
            raise HTTPException(status_code=422, detail=str(err)) from err
        result["cost"] = _estimate_cost(time.perf_counter() - t0, 0.0)
        return result

    @web.post("/v1/reconstruct")
    async def reconstruct_endpoint(request: Request):
        if not _check_auth(request.headers.get("authorization")):
            raise HTTPException(status_code=401, detail="Unauthorized.")
        t_total0 = time.perf_counter()
        form = await request.form()
        frames_pack = form.get("framesPack")
        video = form.get("video")
        use_pack = frames_pack is not None and hasattr(frames_pack, "read")
        if not use_pack and (video is None or not hasattr(video, "read")):
            raise HTTPException(status_code=400, detail="Missing framesPack or video file field.")
        scramble = str(form.get("scramble") or "")
        try:
            start_ms = float(form.get("startMs") or 0.0)
            stop_ms = float(form.get("stopMs") or 0.0)
            sample_fps = float(form.get("sampleFps") or 20.0)
        except ValueError as err:
            raise HTTPException(status_code=400, detail="Invalid numeric parameter.") from err
        top_face = str(form.get("topFace") or "D")
        front_face = str(form.get("frontFace") or "B")
        analyze_cfop = str(form.get("analyzeCfop") or "true").lower() not in ("0", "false", "no")
        two_look = str(form.get("twoLook") or "false").lower() in ("1", "true", "yes")
        if top_face not in VALID_FACES or front_face not in VALID_FACES:
            raise HTTPException(status_code=400, detail="Invalid topFace or frontFace.")
        if not scramble.strip() or len(scramble) > 1024:
            raise HTTPException(status_code=400, detail="Invalid scramble.")

        upload_field = frames_pack if use_pack else video
        raw_bytes = await upload_field.read()
        upload_read_ms = (time.perf_counter() - t_total0) * 1000.0
        upload_mb = len(raw_bytes) / (1024 * 1024)
        if not raw_bytes:
            raise HTTPException(status_code=400, detail="Empty upload.")
        if len(raw_bytes) > MAX_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="Upload exceeds 64 MiB limit.")

        # 1. Extract JPEG frames on the cheap CPU container (or unpack pre-trimmed client frames).
        t_dec0 = time.perf_counter()
        try:
            if use_pack:
                frames = _unpack_frames_pack(raw_bytes)
                frames_decoded = len(frames)
            else:
                suffix = Path(getattr(video, "filename", None) or "solve.webm").suffix or ".webm"
                frames, frames_decoded = _decode_frames_to_jpegs(raw_bytes, suffix, start_ms, stop_ms, sample_fps)
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err)) from err
        finally:
            del raw_bytes
        decode_ms = (time.perf_counter() - t_dec0) * 1000.0

        # Normalize timestamps to 0-based solve clock so CubeDecoder (which assumes startMs=0)
        # doesn't treat pre-solve inspection frames as part of the solve.
        rel_frames = [(t_ms - start_ms, jpg_bytes) for (t_ms, jpg_bytes) in frames]

        # 2. Call the T4 GPU worker ONLY for ONNX bbox+pose inference!
        t_gpu0 = time.perf_counter()
        gpu_res = await infer_remote(rel_frames)
        gpu_wall_ms = (time.perf_counter() - t_gpu0) * 1000.0
        payload = gpu_res["payload"]
        inference_ms = float(gpu_res["inferenceMs"])
        model_load_ms = float(gpu_res["modelLoadMs"])
        providers = gpu_res["providers"]
        gpu_exec_s = (float(gpu_res["gpuExecMs"]) + model_load_ms) / 1000.0

        # 3. Run C++17 fitter + legal-move decoder on the cheap CPU container.
        cli_stop = max(0.0, float(stop_ms) - start_ms) if stop_ms > start_ms else max(0.0, float(stop_ms))
        t_solve0 = time.perf_counter()
        proc = subprocess.run(
            [str(CLOUD_BIN), scramble.strip(), f"{cli_stop:.3f}", top_face, front_face, "80"],
            input=payload,
            capture_output=True,
            timeout=45,
            check=False,
        )
        solve_ms = (time.perf_counter() - t_solve0) * 1000.0
        if proc.returncode != 0:
            raise HTTPException(status_code=500, detail="Native reconstruction process failed.")
        decoded = json.loads(proc.stdout.decode("utf-8"))

        # Shift returned move timestamps back onto the clip clock for client compatibility.
        if start_ms > 0 and decoded.get("report") and decoded["report"].get("moves"):
            for m in decoded["report"]["moves"]:
                if m.get("startMs", 0) < 0 or m.get("endMs", 0) < 0:
                    m["startMs"] = start_ms - 1.0
                    m["endMs"] = start_ms - 1.0
                else:
                    m["startMs"] = float(m["startMs"]) + start_ms
                    m["endMs"] = float(m["endMs"]) + start_ms

        # 4. Run C++17 CFOP decision review on CPU.
        cfop_result = None
        cfop_ms = 0.0
        report = decoded.get("report")
        if analyze_cfop and decoded.get("solved") and report and report.get("states") and report.get("moves"):
            t_c0 = time.perf_counter()
            try:
                start_state = report["states"][0]
                move_alg = " ".join(m["move"] for m in report["moves"])
                color_to_face = {"white": "U", "yellow": "D", "green": "F", "blue": "B", "red": "R", "orange": "L"}
                cross_face = "D"
                for ph in report.get("phases", []):
                    label = str(ph.get("label", "")).lower()
                    if "cross" in label:
                        cn = str(ph.get("caseName") or "").strip()
                        if cn in VALID_FACES:
                            cross_face = cn
                            break
                        if cn.lower() in color_to_face:
                            cross_face = color_to_face[cn.lower()]
                            break
                cfop_result = _run_cfop(start_state, move_alg, cross_face, two_look)
            except Exception:
                cfop_result = None
            cfop_ms = (time.perf_counter() - t_c0) * 1000.0

        total_ms = (time.perf_counter() - t_total0) * 1000.0
        cpu_total_s = max(0.0, total_ms / 1000.0)
        cost = _estimate_cost(cpu_total_s, gpu_exec_s)

        print(
            f"reconstruct: mode={'pack' if use_pack else 'video'} solved={decoded.get('solved')} reason={decoded.get('reason')} "
            f"start={start_ms:.0f}ms stop={stop_ms:.0f}ms dur={cli_stop:.0f}ms "
            f"size={upload_mb:.2f}MiB read={upload_read_ms:.0f}ms decode={decode_ms:.0f}ms "
            f"gpuWall={gpu_wall_ms:.0f}ms gpuExec={gpu_exec_s*1000:.0f}ms infer={inference_ms:.0f}ms "
            f"load={model_load_ms:.0f}ms solve={solve_ms:.0f}ms cfop={cfop_ms:.0f}ms "
            f"fitted={decoded.get('fittedFrames')}/{decoded.get('totalFrames')} moves={decoded.get('decodedMoves')} "
            f"cost_active=${cost['activeTotalUsd']:.5f} cost_tail=${cost['withScaledownTailUsd']:.5f}"
        )

        return {
            **decoded,
            "cfop": cfop_result,
            "cost": cost,
            "timings": {
                "uploadMb": round(upload_mb, 2),
                "uploadReadMs": round(upload_read_ms, 1),
                "modelLoadMs": round(model_load_ms, 1),
                "decodeMs": round(decode_ms, 1),
                "inferenceMs": round(inference_ms, 1),
                "gpuWallMs": round(gpu_wall_ms, 1),
                "solveMs": round(solve_ms, 1),
                "cfopMs": round(cfop_ms, 1),
                "totalMs": round(total_ms, 1),
                "framesDecoded": frames_decoded,
                "framesSampled": len(frames),
                "providers": providers,
            },
        }

    return web


try:
    import modal
except ImportError:
    modal = None

if modal is not None:
    cpu_image = (
        modal.Image.debian_slim(python_version="3.11")
        .apt_install("cmake", "g++", "build-essential", "libglib2.0-0", "libgl1")
        .pip_install("fastapi[standard]", "python-multipart", "opencv-python-headless", "numpy")
        .add_local_dir(str(REPO_ROOT / "native" / "ios" / "Core"), remote_path="/src/native/ios/Core", copy=True)
        .add_local_dir(str(REPO_ROOT / "packages" / "cfop"), remote_path="/src/packages/cfop", copy=True)
        .add_local_dir(str(REPO_ROOT / "cloud"), remote_path="/src/cloud", copy=True)
        .run_commands(
            "cmake -S /src/cloud -B /tmp/build -DCMAKE_BUILD_TYPE=Release && "
            "cmake --build /tmp/build -j && "
            "mkdir -p /opt/cptimer && "
            "cp /tmp/build/cptimer_cloud /tmp/build/cfop /opt/cptimer/ && "
            "rm -rf /tmp/build"
        )
    )

    gpu_image = (
        modal.Image.debian_slim(python_version="3.11")
        .apt_install("libglib2.0-0", "libgl1")
        .pip_install("onnxruntime-gpu[cuda,cudnn]", "opencv-python-headless", "numpy")
        .add_local_dir(str(REPO_ROOT / "packages" / "app" / "public" / "models"), remote_path="/models", copy=True)
    )

    app = modal.App("cptimer-vision-api")

    @app.cls(
        image=gpu_image,
        gpu=os.environ.get("CPTIMER_MODAL_GPU", "T4"),
        cpu=GPU_CORES,
        memory=int(GPU_RAM_GIB * 1024),
        scaledown_window=TAIL_WINDOW_S,
        timeout=90,
    )
    class GpuVision:
        @modal.enter()
        def load(self):
            import onnxruntime as ort

            if hasattr(ort, "preload_dlls"):
                ort.preload_dlls(cuda=True, cudnn=True)
            t0 = time.perf_counter()
            bbox_path = MODELS_DIR / BBOX_FILE
            pose_path = MODELS_DIR / POSE_FILE
            _verify_model(bbox_path, PINNED_SHA256[BBOX_FILE])
            _verify_model(pose_path, PINNED_SHA256[POSE_FILE])
            providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
            self.bbox_sess = ort.InferenceSession(str(bbox_path), providers=providers)
            self.pose_sess = ort.InferenceSession(str(pose_path), providers=providers)
            self.load_ms = (time.perf_counter() - t0) * 1000.0
            self.first_call = True

        @modal.method()
        def infer(self, frames: list) -> dict:
            t0 = time.perf_counter()
            payload, inference_ms, _ = _infer_frames_on_gpu(frames, self.bbox_sess, self.pose_sess)
            exec_ms = (time.perf_counter() - t0) * 1000.0
            load_ms = self.load_ms if self.first_call else 0.0
            self.first_call = False
            return {
                "payload": payload,
                "inferenceMs": inference_ms,
                "modelLoadMs": load_ms,
                "gpuExecMs": exec_ms,
                "providers": self.bbox_sess.get_providers(),
            }

    @app.function(
        image=cpu_image,
        cpu=CPU_CORES,
        memory=int(CPU_RAM_GIB * 1024),
        scaledown_window=TAIL_WINDOW_S,
        timeout=180,
    )
    @modal.asgi_app()
    def api():
        gpu_worker = GpuVision()

        async def _infer_async(frames: list) -> dict:
            return await gpu_worker.infer.remote.aio(frames)

        return create_fastapi_app(_infer_async)
