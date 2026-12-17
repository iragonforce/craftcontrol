from __future__ import annotations

import logging
import re
import time
from datetime import datetime
from typing import Any, Callable


def _default_docker_factory() -> Any:
    import docker as docker_sdk
    return docker_sdk.from_env()


class BedrockClient:
    def __init__(
        self,
        container_name: str,
        gamerules: list[str],
        console_wait_seconds: float = 1.0,
        docker_factory: Callable[[], Any] | None = None,
    ) -> None:
        self.container_name = container_name
        self.gamerules = gamerules
        self.console_wait_seconds = console_wait_seconds
        self._docker_factory = docker_factory or _default_docker_factory

    def send(self, parts: list[str]) -> None:
        if not parts or any(not re.fullmatch(r"[a-z0-9_-]+", part, re.IGNORECASE) for part in parts):
            raise ValueError("Comando inválido")
        client = self._docker_factory()
        try:
            container = client.containers.get(self.container_name)
            self._write(container, " ".join(parts) + "\n")
        finally:
            client.close()

    def send_and_read(self, parts: list[str]) -> str:
        if not parts or any(not re.fullmatch(r"[a-z0-9_-]+", part, re.IGNORECASE) for part in parts):
            raise ValueError("Comando inválido")
        client = self._docker_factory()
        try:
            container = client.containers.get(self.container_name)
            since = int(time.time()) - 1
            self._write(container, " ".join(parts) + "\n")
            time.sleep(self.console_wait_seconds)
            return container.logs(since=since, tail=50).decode("utf-8", errors="replace")
        finally:
            client.close()

    _VALID_GAME_MODES = {"survival", "creative", "adventure"}

    def set_operator(self, player: str, enabled: bool) -> None:
        if not re.fullmatch(r"[a-z0-9 _-]{1,32}", player, re.IGNORECASE):
            raise ValueError("Jogador inválido")
        client = self._docker_factory()
        try:
            container = client.containers.get(self.container_name)
            self._write(container, f'{"op" if enabled else "deop"} "{player}"\n')
        finally:
            client.close()

    def set_game_mode(self, player: str, mode: str) -> None:
        if not re.fullmatch(r"[a-z0-9 _-]{1,32}", player, re.IGNORECASE):
            raise ValueError("Jogador inválido")
        if mode not in self._VALID_GAME_MODES:
            raise ValueError("modo de jogo inválido")
        client = self._docker_factory()
        try:
            container = client.containers.get(self.container_name)
            self._write(container, f'gamemode {mode} "{player}"\n')
        finally:
            client.close()

    def set_telemetry_metric(self, metric: str, enabled: bool) -> None:
        """Enable or disable one opt-in telemetry metric in the pack.

        The name is checked against the manager's allowlist before it gets
        here; this guard is the second one, so no caller can turn this into a
        generic console channel.
        """
        if not re.fullmatch(r"[A-Za-z]{1,32}", metric):
            raise ValueError("Métrica de telemetria inválida")
        client = self._docker_factory()
        try:
            container = client.containers.get(self.container_name)
            verb = "enable" if enabled else "disable"
            self._write(container, f"scriptevent bedrock_telemetry:metrics {verb} {metric}\n")
        finally:
            client.close()

    def request_telemetry_snapshot(self) -> str:
        client = self._docker_factory()
        try:
            container = client.containers.get(self.container_name)
            since = int(time.time()) - 1
            self._write(container, "scriptevent bedrock_telemetry:sync full\n")
            time.sleep(self.console_wait_seconds)
            return container.logs(since=since, tail=250).decode("utf-8", errors="replace")
        finally:
            client.close()

    @staticmethod
    def _uses_native_console(container: Any) -> bool:
        # itzg's dedicated server wrapper owns a separate console FIFO when
        # Docker stdin is closed. Do not silently write to an inactive socket.
        attrs = getattr(container, "attrs", None)
        return isinstance(attrs, dict) and attrs.get("Config", {}).get("OpenStdin") is False

    @staticmethod
    def _write(container: Any, commands: str) -> None:
        if BedrockClient._uses_native_console(container):
            lines = [line for line in commands.splitlines() if line.strip()]
            for index, line in enumerate(lines):
                # Preserve Bedrock quoting (e.g. player names with spaces).
                # No shell interpolation and no automatic retry of mutations.
                result = container.exec_run(["send-command", line])
                if result.exit_code != 0:
                    raise RuntimeError(f"send-command failed (exit {result.exit_code})")
                if index + 1 < len(lines):
                    time.sleep(0.1)
            return
        channel = container.attach_socket(params={"stdin": 1, "stream": 1, "stdout": 0, "stderr": 0})
        try:
            raw_socket = getattr(channel, "_sock", channel)
            raw_socket.sendall(commands.encode("utf-8"))
        finally:
            channel.close()

    @staticmethod
    def parse_gamerules(logs: str, gamerules: list[str]) -> dict[str, str]:
        values: dict[str, str] = {}
        for rule in gamerules:
            matches = re.findall(rf"{re.escape(rule)}[^\r\n]*?\b(true|false|-?\d+)\b", logs, re.IGNORECASE)
            if matches:
                values[rule] = matches[-1].lower()
        return values

    @staticmethod
    def parse_players(logs: str, history: str) -> tuple[list[str], int, int]:
        players: list[str] = []
        online = maximum = 0
        markers = list(re.finditer(r"There are\s+(\d+)/(\d+)\s+players online:?", logs, re.IGNORECASE))
        if markers:
            current = markers[-1]
            online, maximum = int(current.group(1)), int(current.group(2))
            if online == 0:
                return [], 0, maximum
            for line in logs[current.end():].splitlines():
                clean = re.sub(r"^\[[^]]+\]\s*", "", line).strip()
                if not clean or re.search(r"gamerule|Game rule|INFO|WARN|ERROR", clean, re.IGNORECASE):
                    continue
                players.extend(name.strip() for name in clean.split(",") if name.strip())
                if len(players) >= online:
                    break
        if not players:
            connected: dict[str, str] = {}
            for line in history.splitlines():
                joined = re.search(r"Player connected:\s*([^,]+),\s*xuid:", line, re.IGNORECASE)
                left = re.search(r"Player disconnected:\s*([^,]+),\s*xuid:", line, re.IGNORECASE)
                if joined:
                    name = joined.group(1).strip()
                    connected[name.casefold()] = name
                elif left:
                    connected.pop(left.group(1).strip().casefold(), None)
            players = list(connected.values())
            online = len(players)
        return players[:online], online, maximum

    @staticmethod
    def parse_xuids(history: str) -> dict[str, str]:
        result: dict[str, str] = {}
        for name, xuid in re.findall(r"Player connected:\s*([^,]+),\s*xuid:\s*([^,\s]+)", history, re.IGNORECASE):
            result[name.strip()] = xuid.strip()
        return result

    @staticmethod
    def _fresh_console_logs(container: Any, started: float) -> str:
        # Docker's since filter has second granularity. Strip the Docker
        # timestamp after excluding records from before this query.
        raw = container.logs(since=int(started), timestamps=True).decode("utf-8", errors="replace")
        fresh = []
        for line in raw.splitlines():
            stamp, separator, message = line.partition(" ")
            if not separator:
                continue
            try:
                observed = datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()
            except ValueError:
                continue
            if observed >= started:
                fresh.append(message)
        return "\n".join(fresh)

    @staticmethod
    def _native_gamerules(logs: str, rules: list[str]) -> dict[str, str]:
        # Only accept actual console responses, not values embedded in
        # telemetry JSON, error messages, or unrelated commands.
        allowed = set(rules)
        values = {}
        for line in logs.splitlines():
            match = re.fullmatch(r"(?:\[[^\]]*INFO\]\s*)?([a-z0-9_]+)\s*=\s*(true|false|-?\d+)\s*", line, re.IGNORECASE)
            if match and match[1].lower() in allowed:
                values[match[1].lower()] = match[2].lower()
        return values

    def _native_query(self, container: Any, rules: list[str], *, include_players: bool = False) -> tuple[dict[str, str], str]:
        started = time.time()
        commands = "".join(f"gamerule {rule}\n" for rule in rules)
        if include_players:
            commands += "list\n"
        self._write(container, commands)
        deadline = time.monotonic() + max(5.0, self.console_wait_seconds)
        values: dict[str, str] = {}
        while True:
            logs = self._fresh_console_logs(container, started)
            values.update(self._native_gamerules(logs, rules))
            listed = not include_players or bool(re.search(r"There are\s+\d+/\d+\s+players online", logs, re.IGNORECASE))
            if len(values) == len(rules) and listed:
                return values, logs
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                # Never publish a misleading complete reconciliation or
                # empty roster when the console response was incomplete.
                missing = sorted(set(rules) - values.keys())
                if not include_players:
                    # Targeted reconciliation retries exceptions immediately.
                    # Return confirmed values only to avoid a tight retry loop
                    # for a missing or unsupported rule.
                    logging.getLogger(__name__).warning("Incomplete targeted gamerule query: %s", missing)
                    return values, logs
                raise RuntimeError(f"Incomplete Bedrock console response: missing rules={missing}; player list received={listed}")
            time.sleep(min(0.2, remaining))

    def query_state(self) -> tuple[dict[str, str], list[str], int, int, dict[str, str]]:
        client = self._docker_factory()
        try:
            container = client.containers.get(self.container_name)
            if self._uses_native_console(container):
                gamerules, logs = self._native_query(container, self.gamerules, include_players=True)
            else:
                since = int(time.time()) - 1
                commands = "".join(f"gamerule {rule}\n" for rule in self.gamerules) + "list\n"
                self._write(container, commands)
                time.sleep(self.console_wait_seconds)
                logs = container.logs(since=since, tail=250).decode("utf-8", errors="replace")
                gamerules = self.parse_gamerules(logs, self.gamerules)
            history = container.logs(tail=5000).decode("utf-8", errors="replace")
        finally:
            client.close()
        players, online, maximum = self.parse_players(logs, history)
        return gamerules, players, online, maximum, self.parse_xuids(history)

    def query_gamerules(self, rules: set[str]) -> dict[str, str]:
        client = self._docker_factory()
        try:
            container = client.containers.get(self.container_name)
            if self._uses_native_console(container):
                values, _ = self._native_query(container, sorted(rules))
                return values
            since = int(time.time()) - 1
            self._write(container, "".join(f"gamerule {rule}\n" for rule in sorted(rules)))
            time.sleep(self.console_wait_seconds)
            logs = container.logs(since=since, tail=max(30, len(rules) * 5)).decode("utf-8", errors="replace")
        finally:
            client.close()
        return self.parse_gamerules(logs, sorted(rules))
