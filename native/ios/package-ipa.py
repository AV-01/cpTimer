#!/usr/bin/env python3
"""Package an unsigned iPhone device build for signing locally with iloader."""
import argparse
import os
import plistlib
import stat
import struct
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

RELEASE_VERSION = '1.6.2'
RELEASE_BUILD = '11'
BUNDLE_IDENTIFIER = 'com.cptimer.cubevision.v150'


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
            return struct.unpack_from('<I', commands, offset + 8)[0] == 2
        offset += size
    return False


def package(app, output):
    if output.exists() or output.is_symlink():
        raise FileExistsError(f'Refusing to overwrite a preserved IPA: {output}')
    with (app / 'Info.plist').open('rb') as handle:
        info = plistlib.load(handle)
    if (info.get('CFBundleShortVersionString') != RELEASE_VERSION
            or info.get('CFBundleVersion') != RELEASE_BUILD):
        raise ValueError(
            f'Expected CubeVision {RELEASE_VERSION} ({RELEASE_BUILD}); '
            f"the app identifies as {info.get('CFBundleShortVersionString')!r} "
            f"({info.get('CFBundleVersion')!r})")
    if (info.get('CFBundleIdentifier') != BUNDLE_IDENTIFIER
            or not iphone_executable(app / info['CFBundleExecutable'])):
        raise ValueError('Expected an arm64 iPhone Cube-Vision device build')
    for name in ('cube-pose-192.mlmodelc',):
        directory = app / 'Models' / name
        if not directory.is_dir() or not any(path.is_file() and path.stat().st_size > 0 for path in directory.rglob('*')):
            raise ValueError(f'The device build is missing the compiled Apple model: {name}')
    if any(app.rglob('*.onnx')):
        raise ValueError('This release must not include the obsolete ONNX/CPU fallback')

    top = f'Payload/{app.name}'
    output.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(
        prefix=f'{output.name}.', suffix='.partial', dir=output.parent)
    os.close(descriptor)
    tmp = Path(temporary)
    try:
        with ZipFile(tmp, 'w', compression=ZIP_DEFLATED, compresslevel=5) as ipa:
            for path in sorted(app.rglob('*')):
                dest = f'{top}/{path.relative_to(app).as_posix()}'
                if path.is_symlink():
                    item = ZipInfo(dest)
                    item.create_system = 3
                    item.external_attr = (stat.S_IFLNK | 0o777) << 16
                    ipa.writestr(item, os.readlink(path))
                elif path.is_file():
                    ipa.write(path, dest)
        with ZipFile(tmp) as ipa:
            if invalid := ipa.testzip():
                raise ValueError(f'Corrupt IPA member: {invalid}')
        # Publish atomically without replacing an IPA created during packaging.
        os.link(tmp, output)
    finally:
        tmp.unlink(missing_ok=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    package(args.app, args.output)
