"""Bake the pinned fp16 detector to the one shape the native app uses.

Core ML's execution provider wants static input shapes. The upstream fp16
checkpoint carries symbolic height/width/anchors; the app always runs one
640x640 image at a time. Nothing here changes weights or operators, only the
declared input/output dimensions and (for the fp16 export) node ordering.
"""
import sys

import onnx
from onnx.tools import update_model_dims


def topological_order(graph):
    available = {value.name for value in graph.input} | {value.name for value in graph.initializer}
    pending = list(graph.node)
    ordered = []
    while pending:
        rest = []
        progress = False
        for node in pending:
            if node.op_type == "Constant" or all(name in available or name == "" for name in node.input):
                ordered.append(node)
                available.update(name for name in node.output if name)
                progress = True
            else:
                rest.append(node)
        if not progress:
            raise RuntimeError("ONNX graph contains a cycle or an unknown input")
        pending = rest
    graph.ClearField("node")
    graph.node.extend(ordered)


source, target = sys.argv[1:3]
model = onnx.load(source, load_external_data=False)
topological_order(model.graph)
model = update_model_dims.update_inputs_outputs_dims(
    model,
    {"images": [1, 3, 640, 640]},
    {"output0": [1, 5, 8400]},
)
onnx.save(model, target)
print(f"static detector baked to 1x3x640x640 -> {target}")
