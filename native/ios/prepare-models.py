"""Export the pinned fp32 checkpoints as static Apple ML Programs.

Conversion is a build step, never a download or compiler dependency on the phone.
Float32 compute preserves cpTimer's preprocessing/tensor contract and keypoint
confidence. Apple's GPU supports float32 ML Programs; the ANE does not. Full
fp16 failed the unchanged raw-output parity gates, so this release prioritizes
GPU inference and accuracy over the smaller fp16/ANE candidate. Parity cases
are checked on Apple's runtime before a device artifact is delivered.
"""
import argparse
import json
from pathlib import Path
import warnings

import coremltools as ct
import numpy as np
import onnx
from onnx2torch import convert
import onnxruntime as ort
import torch
from pose_model import pose_at_edge


def convert_model(source: Path, destination: Path, edge: int):
    graph = pose_at_edge(onnx.load(source), edge)
    model = convert(graph).eval()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 3
    reference = ort.InferenceSession(graph.SerializeToString(), options, providers=["CPUExecutionProvider"])
    examples = []
    for case in (0, 1):
        if case == 0:
            image = np.zeros((1, 3, edge, edge), dtype=np.float32)
        else:
            # Nonuniform synthetic pixels catch RGB/layout, resize, reshape,
            # coordinate and keypoint output errors without sharing user video.
            grid = np.arange(edge * edge, dtype=np.float32).reshape(edge, edge)
            image = np.stack([np.remainder(grid * k, 251) / 250 for k in (1, 3, 7)])[None]
        with torch.no_grad():
            actual = model(torch.from_numpy(image)).numpy()
        expected = reference.run(None, {"images": image})[0]
        np.testing.assert_allclose(actual, expected, atol=0.03, rtol=0.003,
                                   err_msg=f"PyTorch bridge parity: {source.name} case {case}")
        examples.append({"edge": edge, "case": case, "dims": list(expected.shape),
                         "output": expected.ravel().tolist()})
    with torch.no_grad(), warnings.catch_warnings():
        warnings.simplefilter("ignore", torch.jit.TracerWarning)
        traced = torch.jit.trace(model, torch.zeros(1, 3, edge, edge), check_trace=False)
    apple = ct.convert(traced,
        inputs=[ct.TensorType(name="images", shape=(1, 3, edge, edge), dtype=np.float32)],
        outputs=[ct.TensorType(name="output0", dtype=np.float32)],
        minimum_deployment_target=ct.target.iOS17,
        compute_precision=ct.precision.FLOAT32, convert_to="mlprogram", skip_model_load=True)
    apple.author = "cpTimer native build, derived from the pinned magic-stew checkpoint"
    apple.short_description = "Cube detector/keypoints, static float32 tensor interface and GPU-compatible float32 compute"
    apple.save(str(destination))
    return examples


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    args.destination.mkdir(parents=True, exist_ok=True)
    torch.set_num_threads(3)
    parity = []
    parity.extend(convert_model(args.source / "cube-pose-256.onnx",
        args.destination / "cube-pose-192.mlpackage", 192))
    (args.destination / "parity.json").write_text(json.dumps(parity))
