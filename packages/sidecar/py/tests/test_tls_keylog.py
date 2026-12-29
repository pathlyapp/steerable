"""An unusable ``SSLKEYLOGFILE`` must not take the network down with it."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest

from steerable_sidecar.tls_keylog import drop_unusable_tls_keylog


def test_unopenable_file_is_dropped_and_clients_build(monkeypatch, tmp_path, caplog) -> None:
    # A directory cannot be opened for appending on any platform or as root.
    monkeypatch.setenv("SSLKEYLOGFILE", str(tmp_path))
    with pytest.raises(OSError):
        httpx.AsyncClient()

    assert drop_unusable_tls_keylog() is True

    httpx.AsyncClient()
    assert "SSLKEYLOGFILE" in caplog.text


def test_usable_file_stays_configured(tmp_path: Path) -> None:
    env = {"SSLKEYLOGFILE": str(tmp_path / "keys.log")}
    assert drop_unusable_tls_keylog(env) is False
    assert env == {"SSLKEYLOGFILE": str(tmp_path / "keys.log")}


@pytest.mark.parametrize("env", [{}, {"SSLKEYLOGFILE": ""}])
def test_unset_variable_is_a_no_op(env: dict[str, str]) -> None:
    assert drop_unusable_tls_keylog(env) is False


async def test_sidecar_lists_models_with_unusable_keylog(
    e2e_gate, sidecar_factory, tmp_path: Path
) -> None:
    """The reported failure: testing an ``http://`` endpoint in settings."""
    body = json.dumps({"data": [{"id": "gw-model"}]}).encode()

    async def serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        await reader.readuntil(b"\r\n\r\n")
        writer.write(
            b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n"
            + f"content-length: {len(body)}\r\n\r\n".encode()
            + body
        )
        await writer.drain()
        writer.close()

    gateway = await asyncio.start_server(serve, "127.0.0.1", 0)
    port = gateway.sockets[0].getsockname()[1]
    try:
        client = await sidecar_factory(env_overrides={"SSLKEYLOGFILE": str(tmp_path)})
        result = await client.request(
            "models.list", {"baseUrl": f"http://127.0.0.1:{port}/v1", "refresh": True}
        )
    finally:
        gateway.close()
        await gateway.wait_closed()
    assert "gw-model" in json.dumps(result)
