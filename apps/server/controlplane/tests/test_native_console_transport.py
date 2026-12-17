"""Regression coverage for native itzg console transport (no Docker required)."""
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from src.server.console import BedrockClient


class NativeConsoleTests(unittest.TestCase):
    def setUp(self):
        self.container = MagicMock()
        self.container.attrs = {"Config": {"OpenStdin": False, "Tty": False}}
        self.container.exec_run.return_value = SimpleNamespace(exit_code=0, output=b"")
        self.docker = MagicMock()
        self.docker.containers.get.return_value = self.container
        self.client = BedrockClient("bedrock", ["pvp", "spawnradius"], docker_factory=lambda: self.docker)

    @patch("src.server.console.time.sleep")
    def test_closed_stdin_uses_one_native_command_per_line(self, _sleep):
        self.client._write(self.container, 'gamerule pvp\nop "Player Name"\n')
        self.assertEqual([call.args[0] for call in self.container.exec_run.call_args_list],
                         [["send-command", "gamerule pvp"], ["send-command", 'op "Player Name"']])
        self.container.attach_socket.assert_not_called()

    def test_native_failure_is_not_silently_retried(self):
        self.container.exec_run.return_value = SimpleNamespace(exit_code=1, output=b"failure")
        with self.assertRaisesRegex(RuntimeError, "send-command failed"):
            self.client.send(["gamerule", "pvp"])
        self.container.exec_run.assert_called_once()
        self.container.attach_socket.assert_not_called()
        self.docker.close.assert_called_once()

    def test_open_stdin_keeps_attach_transport(self):
        self.container.attrs = {"Config": {"OpenStdin": True}}
        channel = self.container.attach_socket.return_value
        self.client._write(self.container, "list\n")
        channel._sock.sendall.assert_called_once_with(b"list\n")
        channel.close.assert_called_once()
        self.container.exec_run.assert_not_called()

    def test_fresh_log_window_excludes_old_records_in_same_second(self):
        self.container.logs.return_value = (
            b"2026-12-17T20:00:00.100000000Z [INFO] pvp = false\n"
            b"2026-12-17T20:00:00.700000000Z [INFO] pvp = true\n"
        )
        from datetime import datetime
        start = datetime.fromisoformat("2026-12-17T20:00:00.500000+00:00").timestamp()
        self.assertEqual(self.client._fresh_console_logs(self.container, start), "[INFO] pvp = true")

    def test_parser_ignores_telemetry_and_error_lines(self):
        logs = ('[INFO] [Scripting] {"pvp": false}\n'
                '[INFO] pvp = true\n'
                '[INFO] spawnradius = 1\n'
                '[ERROR] pvp = false\n')
        self.assertEqual(self.client._native_gamerules(logs, ["pvp", "spawnradius"]),
                         {"pvp": "true", "spawnradius": "1"})

    @patch("src.server.console.time.sleep")
    def test_full_query_waits_for_late_gamerule_and_player_list(self, _sleep):
        self.container.logs.side_effect = [
            b"2026-12-17T20:00:01Z [INFO] pvp = true\n",
            b"2026-12-17T20:00:01Z [INFO] pvp = true\n"
            b"2026-12-17T20:00:02Z [INFO] spawnradius = 1\n"
            b"2026-12-17T20:00:02Z [INFO] There are 0/10 players online:\n",
            b"",
        ]
        from datetime import datetime
        start = datetime.fromisoformat("2026-12-17T20:00:00+00:00").timestamp()
        with patch("src.server.console.time.time", return_value=start):
            values, players, online, maximum, _ = self.client.query_state()
        self.assertEqual(values, {"pvp": "true", "spawnradius": "1"})
        self.assertEqual((players, online, maximum), ([], 0, 10))
        self.docker.close.assert_called_once()

    @patch("src.server.console.time.sleep")
    def test_incomplete_full_query_fails_instead_of_publishing_empty_roster(self, _sleep):
        self.container.logs.return_value = b""
        with patch("src.server.console.time.monotonic", side_effect=[0.0, 6.0]):
            with self.assertRaisesRegex(RuntimeError, "Incomplete Bedrock console response"):
                self.client.query_state()
        self.docker.close.assert_called_once()

    @patch("src.server.console.time.sleep")
    def test_targeted_timeout_returns_only_confirmed_values(self, _sleep):
        from datetime import datetime
        start = datetime.fromisoformat("2026-12-17T20:00:00+00:00").timestamp()
        self.container.logs.return_value = b"2026-12-17T20:00:01Z [INFO] pvp = true\n"
        with patch("src.server.console.time.time", return_value=start), patch("src.server.console.time.monotonic", side_effect=[0.0, 6.0]):
            self.assertEqual(self.client.query_gamerules({"pvp", "spawnradius"}), {"pvp": "true"})


if __name__ == "__main__":
    unittest.main()
