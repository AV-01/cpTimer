"""Resize the pinned fully-convolutional pose graph without changing weights."""
from copy import deepcopy

import numpy as np
import onnx
from onnx import numpy_helper


def pose_at_edge(source, edge):
    if edge < 128 or edge > 256 or edge % 32:
        raise ValueError("Pose edge must be a multiple of 32 from 128 to 256")
    model = deepcopy(source)
    tensors = {value.name: value for value in model.graph.initializer}
    replacements = {
        "/model.10/m/m.0/attn/Constant_output_0": np.array([1, 4, 128, (edge // 32) ** 2], dtype=np.int64),
        "/model.10/m/m.0/attn/Constant_3_output_0": np.array([1, 256, edge // 32, edge // 32], dtype=np.int64),
    }
    anchors = []
    strides = []
    for stride in (8, 16, 32):
        rows, columns = np.meshgrid(np.arange(edge // stride, dtype=np.float32),
                                   np.arange(edge // stride, dtype=np.float32), indexing="ij")
        anchors.append(np.stack([columns.ravel() + .5, rows.ravel() + .5]))
        strides.append(np.full((1, rows.size), stride, dtype=np.float32))
    grid = np.concatenate(anchors, axis=1)
    replacements["/model.23/Constant_15_output_0"] = grid[None]
    replacements["/model.23/Constant_16_output_0"] = grid[None]
    replacements["/model.23/Constant_24_output_0"] = grid
    replacements["/model.23/Constant_25_output_0"] = np.concatenate(strides, axis=1)
    replacements["/model.23/Constant_18_output_0"] = np.concatenate(strides, axis=1)
    for name, array in replacements.items():
        if name not in tensors:
            raise ValueError(f"Pinned pose graph changed: missing {name}")
        tensors[name].CopyFrom(numpy_helper.from_array(array, name=name))
    shape = model.graph.input[0].type.tensor_type.shape.dim
    shape[2].dim_value = shape[3].dim_value = edge
    shape = model.graph.output[0].type.tensor_type.shape.dim
    shape[2].dim_value = sum((edge // stride) ** 2 for stride in (8, 16, 32))
    # Intermediate annotations describe the original 256px graph. Inference
    # recomputes the actual sizes; stale annotations must not constrain them.
    model.graph.ClearField("value_info")
    onnx.checker.check_model(model)
    return model
