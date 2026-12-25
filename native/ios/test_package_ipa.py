import importlib.util
from pathlib import Path
import plistlib
import struct
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("package_ipa", Path(__file__).with_name("package-ipa.py"))
packager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packager)


class PackageTests(unittest.TestCase):
    def test_existing_versioned_ipa_is_never_overwritten(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            output = root / "CubeVision-preserved.ipa"
            output.write_bytes(b"previous release")
            with self.assertRaises(FileExistsError):
                packager.package(root / "not-needed.app", output)
            self.assertEqual(output.read_bytes(), b"previous release")

    def test_old_bundle_identity_cannot_be_relabelled_as_new_release(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            app = root / "CubeVision.app"
            app.mkdir()
            (app / "Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier": "com.cptimer.cubevision.v130"}))
            output = root / "CubeVision-new.ipa"
            with self.assertRaises(ValueError):
                packager.package(app, output)
            self.assertFalse(output.exists())

    def test_arm64_simulator_is_not_an_iphone_device_executable(self):
        # Only Mach-O metadata is tested here; these tiny headers are not an app.
        with tempfile.TemporaryDirectory() as folder:
            binary = Path(folder) / "metadata"
            def header(platform, cpu=0x0100000c):
                return (struct.pack("<8I", 0xfeedfacf, cpu, 0, 2, 1, 24, 0, 0)
                        + struct.pack("<6I", 0x32, 24, platform, 0, 0, 0))
            binary.write_bytes(header(2))
            self.assertTrue(packager.iphone_executable(binary))
            binary.write_bytes(header(7))
            self.assertFalse(packager.iphone_executable(binary))
            binary.write_bytes(header(2, 0x01000007))
            self.assertFalse(packager.iphone_executable(binary))
            binary.write_bytes(header(2)[:-1])
            self.assertFalse(packager.iphone_executable(binary))


if __name__ == "__main__":
    unittest.main()
