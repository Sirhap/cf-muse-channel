"""Offline regressions for credential imports, deploy verification and RPC deadlines."""
import contextlib
import io
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import Mock, patch
from zipfile import ZipFile

from client import probe, ws_transport
from scripts import deploy, secrets


class CredentialImportTests(unittest.TestCase):
    def test_import_updates_credential_fields_without_dropping_other_values(self):
        original = {
            "DEMO_KEY": "fixture-existing-key",
            "MUSE_COOKIE": "old=fixture",
            "MUSE_COOKIE_PART_2": "old-fragment",
            "MUSE_VM_ID": "old-vm",
            "MUSE_ADMIN_KEY": "fixture-admin",
            "MANAGED_DEMO_KEY": "fixture-managed",
            "AUTO_APPROVAL_ENABLED": "false",
        }
        with TemporaryDirectory() as directory:
            archive = Path(directory) / "fixture.zip"
            with ZipFile(archive, "w") as zipped:
                zipped.writestr("cookies.txt", "fixture_cookie=new")
                zipped.writestr("vm_id.txt", "fixture-vm")
            updated = secrets.import_archive(archive, original)
        expected = {**original, "MUSE_COOKIE": "", "MUSE_COOKIE_PART_1": "fixture_cookie=new",
                    "MUSE_COOKIE_PART_2": "", "MUSE_VM_ID": "fixture-vm"}
        self.assertEqual(updated, expected)
        self.assertEqual(original["MUSE_VM_ID"], "old-vm")


class DeploymentVerificationTests(unittest.TestCase):
    def setUp(self):
        self.config = Path("fixture-wrangler.jsonc")
        self.target = deploy.WranglerTarget(self.config, "fixture", custom_domain="example.invalid",
                                            owns_managed_do=True)

    def test_counts_rows_from_grouped_status_and_includes_unresolved_tasks(self):
        responses = Mock(side_effect=[
            (200, {"ok": True, "service": "cf-muse-channel"}),
            (200, {
                "channels": {"weixin": {"enabled": True}},
                "tasks": [{"state": "queued", "count": 23}, {"state": "submitting", "count": 4},
                          {"state": "unknown", "count": 2}, {"state": "failed", "count": 50}],
                "outbound": [{"state": "pending", "count": 17}, {"state": "sending", "count": 2},
                             {"state": "delivered", "count": 30}],
            }),
        ])
        result = deploy.verify_target(self.target, admin_key="fixture", http_json=responses)
        self.assertTrue(result.ok)
        self.assertEqual((result.active_tasks, result.pending_outbound), (29, 19))

    def test_rejects_an_invalid_grouped_count(self):
        responses = Mock(side_effect=[
            (200, {"ok": True, "service": "cf-muse-channel"}),
            (200, {"channels": {}, "tasks": [{"state": "queued", "count": "4"}], "outbound": []}),
        ])
        result = deploy.verify_target(self.target, admin_key="fixture", http_json=responses)
        self.assertFalse(result.ok)
        self.assertEqual(result.error, "invalid_managed_status_payload")

    def test_explicit_verify_without_an_origin_fails_before_deploying(self):
        target = deploy.WranglerTarget(self.config, "fixture")
        with patch.object(deploy, "resolve_config_paths", return_value=[self.config]), \
                patch.object(deploy, "load_wrangler_config", return_value=target), \
                patch.object(deploy, "load_admin_key", return_value=None), \
                patch.object(deploy, "deploy_targets", return_value=[
                    deploy.DeployResult("fixture", str(self.config), True, 0.0)]) as run_deploy, \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as stderr:
            status = deploy.main(["--verify"])
        self.assertEqual(status, 2)
        run_deploy.assert_not_called()
        self.assertIn("fixture", stderr.getvalue())

    def test_cancelled_outbound_does_not_block_safe_reset(self):
        status = {"channels": {}, "tasks": [{"state": "succeeded", "count": 1}],
                  "outbound": [{"state": "cancelled", "count": 1}]}
        for mode in ("settled", "recover"):
            with self.subTest(mode=mode):
                self.assertTrue(deploy.check_managed_safe_for_reset(status, mode)[0])


class GatewayDeadlineTests(unittest.TestCase):
    def setUp(self):
        self.gateway = probe.RelayGateway.__new__(probe.RelayGateway)
        self.gateway.ws = Mock()
        self.gateway._request_lock = threading.Lock()
        self.gateway._recv_lock = threading.Lock()
        self.gateway._chunks = {}
        self.gateway.noise = Mock()
        self.gateway.noise.decrypt.side_effect = lambda data: data

    def test_quiet_transport_receives_remaining_rpc_timeout(self):
        self.gateway._open = Mock(return_value=1)
        self.gateway.ws.recv.side_effect = TimeoutError("fixture quiet socket")
        with patch.object(probe.time, "monotonic", side_effect=[10.0, 10.0, 10.0, 10.1, 10.25]):
            with self.assertRaisesRegex(TimeoutError, "response body incomplete"):
                self.gateway.request("sessions.list", timeout=1)
        self.gateway.ws.recv.assert_called_once_with(timeout=0.75)
        self.assertFalse(self.gateway._recv_lock.locked())
        self.assertFalse(self.gateway._request_lock.locked())

    def test_timed_out_queued_rpc_never_sends(self):
        self.gateway._open = Mock()
        with self.gateway._request_lock, self.assertRaises(TimeoutError):
            self.gateway.request("sessions.list", timeout=0.01)
        self.gateway._open.assert_not_called()

    def test_deadline_spans_all_noise_fragments(self):
        inner = probe.ServiceFrame(stream_id=42).SerializeToString()
        payload = probe.ServiceResponse(payload=inner).SerializeToString()
        pieces = [payload[:1], payload[1:]]
        self.gateway.ws.recv.side_effect = [
            (probe.NoiseTransportFrame(chunk_id=12, chunk_index=index, total_chunks=2,
                                       payload=part).SerializeToString(), 2)
            for index, part in enumerate(pieces)
        ]
        with patch.object(probe.time, "monotonic", side_effect=[1, 2, 3]):
            self.assertEqual(self.gateway._read_frame(deadline=10).stream_id, 42)
        self.assertEqual([call.kwargs for call in self.gateway.ws.recv.call_args_list],
                         [{"timeout": 8}, {"timeout": 7}])
        self.assertEqual(self.gateway._chunks, {})

    def test_sync_websocket_passes_through_timeout(self):
        ws = ws_transport.SyncWebSocket()
        ws._ws = Mock()
        ws._ws.recv.return_value = b"x"
        self.assertEqual(ws.recv(timeout=0.5), (b"x", 2))
        ws._ws.recv.assert_called_once_with(timeout=0.5)
