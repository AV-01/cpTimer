#!/usr/bin/env python3
"""Package the device build and local assets for signing on the user's computer."""
import argparse
import os
import plistlib
import stat
import struct
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


def iphone_executable(path):
    with path.open('rb') as image:
        header = image.read(32)
        if len(header) != 32:
            return False
        magic, cpu, _, file_type, count, command_size, _, _ = struct.unpack('<8I', header)
        if (magic, cpu, file_type) != (0xfeedfacf, 0x0100000c, 2):
            return False
        commands = image.read(command_size)
    offset = 0
    for _ in range(count):
        if offset + 8 > len(commands):
            return False
        kind, size = struct.unpack_from('<2I', commands, offset)
        if size < 8 or offset + size > len(commands):
            return False
        if kind == 0x32 and size >= 24:
            return struct.unpack_from('<I', commands, offset + 8)[0] == 2  # iOS, not Simulator
        offset += size
    return False


def package(app, models, output):
    with (app / 'Info.plist').open('rb') as handle:
        info = plistlib.load(handle)
    if (info.get('CFBundleIdentifier') != 'com.cptimer.cubevision'
            or not iphone_executable(app / info['CFBundleExecutable'])):
        raise ValueError('Expected an arm64 iPhone Cube-Vision device build')
    if not (app / 'CubeCore.js').is_file():
        raise ValueError('The device build is missing CubeCore.js')
    model_files = [models / name for name in ('cube-bbox-640.onnx', 'cube-pose-256.onnx')]
    if not all(path.is_file() and path.stat().st_size > 0 for path in model_files):
        raise ValueError('Both pinned ONNX models must be staged locally first')
    if (app / 'Models').exists():
        raise ValueError('Use the model-free device build; models are added only during local packaging')

    top = f'Payload/{app.name}'
    output.parent.mkdir(parents=True, exist_ok=True)
    tmp = output.with_suffix('.partial')
    try:
        with ZipFile(tmp, 'w', compression=ZIP_DEFLATED, compresslevel=5) as ipa:
            for path in sorted(app.rglob('*')):
                dest = f'{top}/{path.relative_to(app).as_posix()}'
                if path.is_symlink():
                    info = ZipInfo(dest)
                    info.create_system = 3
                    info.external_attr = (stat.S_IFLNK | 0o777) << 16
                    ipa.writestr(info, os.readlink(path))
                elif path.is_file():
                    ipa.write(path, dest)
            for path in model_files:
                ipa.write(path, f'{top}/Models/{path.name}')
        with ZipFile(tmp) as ipa:
            if invalid := ipa.testzip():
                raise ValueError(f'Corrupt IPA member: {invalid}')
        tmp.replace(output)
    finally:
        tmp.unlink(missing_ok=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path)
    parser.add_argument('models', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    package(args.app, args.models, args.output)
