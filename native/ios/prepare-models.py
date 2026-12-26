"""Export the pinned pose checkpoint as a mixed-precision ANE-eligible Apple ML Program.

Conversion is a build step, never a download or compiler dependency on the phone.
All convolutions and backbone/neck layers run in fp16 so Core ML can schedule
them on the Apple Neural Engine, while attention softmax/matmul and the
post-conv box/keypoint decode head stay in fp32 to preserve raw coordinate and
probability parity. Parity cases are checked on Apple's runtime before any
device artifact is delivered.
"""
import argparse
import json
from pathlib import Path
import warnings

import coremltools as ct
from coremltools.converters.mil.mil import types
import numpy as np
import onnx
from onnx2torch import convert
import onnxruntime as ort
import torch
from pose_model import pose_at_edge


def _fp16_selector():
    tail_cache = {}

    def select(op):
        if op.op_type in {"softmax", "matmul", "real_div"}:
            return False
        block = op.enclosing_block
        key = id(block)
        if key not in tail_cache:
            tail_names = set()
            visited = set()
            queue = [v.op for v in block.outputs if getattr(v, "op", None) is not None]
            while queue:
                cur = queue.pop()
                if cur in visited or cur.op_type == "conv":
                    continue
                visited.add(cur)
                tail_names.add(cur.name)
                for inp in cur.inputs.values():
                    values = inp if isinstance(inp, (list, tuple)) else [inp]
                    for value in values:
                        parent = getattr(value, "op", None)
                        if parent is not None:
                            queue.append(parent)
            tail_cache[key] = tail_names
        return op.name not in tail_cache[key]

    return select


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
        compute_precision=ct.transform.FP16ComputePrecision(op_selector=_fp16_selector()),
        convert_to="mlprogram", skip_model_load=True)
    main = apple._mil_program.functions["main"]
    convs = [op for op in main.operations if op.op_type == "conv"]
    fp16_convs = sum(1 for op in convs if op.outputs[0].dtype == types.fp16)
    if not convs or fp16_convs != len(convs):
        raise RuntimeError(f"Expected all {len(convs)} conv ops in fp16 for ANE, got {fp16_convs}")
    apple.author = "cpTimer native build, derived from the pinned magic-stew checkpoint"
    apple.short_description = "Cube keypoints, static float32 tensor I/O with mixed fp16/fp32 ANE-eligible compute"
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
