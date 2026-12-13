import fcntl
import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("gadget_native_lock", ROOT / "muse-gadget-extension" / "native_host.py")
NATIVE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(NATIVE)


class GadgetExtensionLockTest(unittest.TestCase):
    def test_replacement_obeys_the_stable_writer_lock(self):
        with tempfile.TemporaryDirectory() as fixture:
            directory = Path(fixture) / "gadget"
            directory.mkdir()
            lock_path = Path(fixture) / ".gadget.gadget-write.lock"
            with patch.object(NATIVE, "PAIRING_DIR", directory), patch.object(
                NATIVE, "replace_pairing_locked", return_value={"ok": True}
            ) as replace:
                with lock_path.open("w") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self.assertEqual(NATIVE.replace_pairing({}, ""), {"ok": False, "reason": "already_running"})
                    replace.assert_not_called()
                self.assertEqual(NATIVE.replace_pairing({}, ""), {"ok": True})
                replace.assert_called_once_with({}, "")

    def test_replacement_preserves_active_legacy_writer(self):
        with tempfile.TemporaryDirectory() as fixture:
            directory = Path(fixture) / "gadget"
            directory.mkdir()
            marker = directory / "pair.lock"
            marker.write_text(str(os.getpid()))
            with patch.object(NATIVE, "PAIRING_DIR", directory), patch.object(NATIVE, "replace_pairing_locked") as replace:
                self.assertEqual(NATIVE.replace_pairing({}, ""), {"ok": False, "reason": "already_running"})
                self.assertEqual(marker.read_text(), str(os.getpid()))
                replace.assert_not_called()


if __name__ == "__main__":
    unittest.main()
