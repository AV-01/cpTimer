import importlib.util
from pathlib import Path
import plistlib
import struct
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

spec = importlib.util.spec_from_file_location("package_ipa", Path(__file__).with_name("package-ipa.py"))
packager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packager)


def executable_header(platform=2, cpu=0x0100000c):
    # Only Mach-O metadata is needed for these packaging contracts.
    return (struct.pack("<8I", 0xfeedfacf, cpu, 0, 2, 1, 24, 0, 0)
            + struct.pack("<6I", 0x32, 24, platform, 0, 0, 0))


def make_app(root, version="1.6.1", build="10", bundle="com.cptimer.cubevision.v150"):
    app = root / "CubeVision.app"
    app.mkdir()
    (app / "Info.plist").write_bytes(plistlib.dumps({
        "CFBundleIdentifier": bundle,
        "CFBundleExecutable": "CubeVision",
        "CFBundleShortVersionString": version,
        "CFBundleVersion": build,
    }))
    executable = app / "CubeVision"
    executable.write_bytes(executable_header())
    executable.chmod(0o755)
    model = app / "Models" / "cube-pose-192.mlmodelc"
    model.mkdir(parents=True)
    (model / "weights.bin").write_bytes(b"model fixture")
    return app


class PackageTests(unittest.TestCase):
    def test_current_release_packages_original_payload_and_preserves_baseline(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            preserved = root / "CubeVision-1.5.1-b8-803f3f5-NativeANE.ipa"
            preserved.write_bytes(b"original NativeANE release")
            app = make_app(root)
            output = root / "CubeVision-1.6.1-b10-abcdef0-TableHands.ipa"
            packager.package(app, output)
            with ZipFile(output) as ipa:
                self.assertEqual(ipa.read("Payload/CubeVision.app/Info.plist"),
                                 (app / "Info.plist").read_bytes())
                self.assertEqual(ipa.read("Payload/CubeVision.app/CubeVision"),
                                 executable_header())
                self.assertEqual(ipa.read("Payload/CubeVision.app/Models/cube-pose-192.mlmodelc/weights.bin"),
                                 b"model fixture")
                executable = ipa.getinfo("Payload/CubeVision.app/CubeVision")
                self.assertEqual((executable.external_attr >> 16) & 0o777, 0o755)
            self.assertEqual(preserved.read_bytes(), b"original NativeANE release")

    def test_existing_versioned_ipa_is_never_overwritten(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            output = root / "CubeVision-preserved.ipa"
            output.write_bytes(b"previous release")
            with self.assertRaises(FileExistsError):
                packager.package(root / "not-needed.app", output)
            self.assertEqual(output.read_bytes(), b"previous release")

    def test_ipa_created_during_packaging_is_never_overwritten(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            app = make_app(root)
            output = root / "CubeVision-1.6.1-b10-abcdef0-TableHands.ipa"
            link = packager.os.link

            def publish_with_competing_ipa(source, destination):
                destination.write_bytes(b"competing preserved release")
                link(source, destination)

            with patch.object(packager.os, "link", side_effect=publish_with_competing_ipa):
                with self.assertRaises(FileExistsError):
                    packager.package(app, output)
            self.assertEqual(output.read_bytes(), b"competing preserved release")
            self.assertEqual(list(root.glob("*.partial")), [])

    def test_wrong_version_cannot_be_relabelled_as_current_release(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            app = make_app(root, version="1.5.1")
            output = root / "CubeVision-1.6.1-b10-abcdef0-TableHands.ipa"
            with self.assertRaisesRegex(ValueError, r"Expected CubeVision 1\.6\.1 \(10\)"):
                packager.package(app, output)
            self.assertFalse(output.exists())

    def test_wrong_build_cannot_be_relabelled_as_current_release(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            app = make_app(root, build="8")
            output = root / "CubeVision-1.6.1-b10-abcdef0-TableHands.ipa"
            with self.assertRaisesRegex(ValueError, r"Expected CubeVision 1\.6\.1 \(10\)"):
                packager.package(app, output)
            self.assertFalse(output.exists())

    def test_nativeane_baseline_cannot_be_packaged_as_tablehands(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            app = make_app(root, version="1.5.1", build="8")
            output = root / "CubeVision-1.6.1-b10-abcdef0-TableHands.ipa"
            with self.assertRaises(ValueError):
                packager.package(app, output)
            self.assertFalse(output.exists())

    def test_old_bundle_identity_cannot_be_relabelled_as_new_release(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            app = make_app(root, bundle="com.cptimer.cubevision.v130")
            output = root / "CubeVision-1.6.1-b10-abcdef0-TableHands.ipa"
            with self.assertRaises(ValueError):
                packager.package(app, output)
            self.assertFalse(output.exists())

    def test_arm64_simulator_is_not_an_iphone_device_executable(self):
        with tempfile.TemporaryDirectory() as folder:
            binary = Path(folder) / "metadata"
            binary.write_bytes(executable_header())
            self.assertTrue(packager.iphone_executable(binary))
            binary.write_bytes(executable_header(7))
            self.assertFalse(packager.iphone_executable(binary))
            binary.write_bytes(executable_header(2, 0x01000007))
            self.assertFalse(packager.iphone_executable(binary))
            binary.write_bytes(executable_header()[:-1])
            self.assertFalse(packager.iphone_executable(binary))


if __name__ == "__main__":
    unittest.main()
