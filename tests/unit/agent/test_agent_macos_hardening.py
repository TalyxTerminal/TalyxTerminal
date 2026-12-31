"""macOS hardening tests for Agent: recycle without resolve, keychain degradation, TLS, research env, and file scanning."""
from __future__ import annotations

import asyncio
import json
import os
import ssl
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from langchain_core.messages import AIMessage
from talyx_sdk import ContractError

from modules.agent.backend import entry as agent_entry
from modules.agent.backend.bots import api as bots_api
from modules.agent.backend.providers import runtime as providers_runtime
from modules.agent.backend.providers import service as providers_service
from modules.agent.backend.research import research_tools
from modules.agent.backend.search import service as search_service
from modules.agent.backend.tools import TOOL_CALL
from modules.agent.backend.usage import rates as usage_rates
from tests.unit.test_agent_runtime import WORKSPACE, agent


def test_changes_revert_passes_unresolved_path_to_recycler(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        async with agent(tmp_path, [AIMessage(content="ok")]) as (service, _):
            cid = service.store.create(WORKSPACE, model="model")["id"]
            turn = service.store.new_turn(cid, WORKSPACE, "create file")
            ws_dir = Path(await service.ctx.platform.workspace_folder(WORKSPACE))
            created = ws_dir / "notes.txt"
            created.write_text("v1", encoding="utf-8")
            service.changes.record_file(turn, "call-1", "/workspace/notes.txt", created, None, b"v1")
            # User modifies the created file so undo recycles it instead of unlinking.
            created.write_text("user edit", encoding="utf-8")

            seen: list[Path] = []
            real_resolve = Path.resolve

            def fake_resolve(self: Path, strict: bool = False) -> Path:
                if self == created:
                    return ws_dir / "resolved-target-sentinel.txt"
                return real_resolve(self, strict=strict)

            monkeypatch.setattr(Path, "resolve", fake_resolve)
            service.changes.recycler = lambda target: seen.append(Path(target))

            await service.changes.revert(WORKSPACE, cid, turn["id"], "undo")
            assert seen == [created]

    asyncio.run(scenario())


def test_secret_store_failed_degrades_gracefully_without_crashing_settings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        async with agent(tmp_path, [AIMessage(content="ok")]) as (service, _):
            service.catalogue.put_connection({
                "id": "openai-locked",
                "name": "OpenAI",
                "providerId": "openai",
                "kind": "official",
                "protocol": "openai",
                "site": None,
                "baseUrl": "https://api.openai.com/v1",
                "secretRef": "model.openai-locked",
            })
            service.catalogue.put_connection({
                "id": "ollama-local",
                "name": "Ollama",
                "providerId": "ollama",
                "kind": "local",
                "protocol": "ollama",
                "site": None,
                "baseUrl": "http://127.0.0.1:11434",
                "secretRef": None,
            })

            async def locked_secret(ref: str):
                raise ContractError("secret_store_failed", "macOS Keychain is locked.")

            service.ctx.platform.secret = locked_secret
            monkeypatch.setattr(agent_entry, "service", service)

            result = await agent_entry.settings("read", {}, WORKSPACE)
            by_id = {c["id"]: c for c in result["connections"]}
            assert by_id["openai-locked"]["credential"]["configured"] is False
            assert by_id["openai-locked"]["credential"]["locked"] is True
            assert by_id["openai-locked"]["credential"]["problem"]["code"] == "secret_store_failed"
            assert by_id["ollama-local"]["credential"] == {"configured": False, "mask": None}

    asyncio.run(scenario())


def test_agent_httpx_clients_use_create_system_ssl_context(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sentinel_ctx = ssl.create_default_context()
    calls: list[str] = []

    def fake_ssl_context(*, cafile=None, use_truststore_on_windows=False):
        calls.append("called")
        return sentinel_ctx

    monkeypatch.setattr(providers_runtime, "create_system_ssl_context", fake_ssl_context)
    monkeypatch.setattr(providers_service, "create_system_ssl_context", fake_ssl_context)
    monkeypatch.setattr(usage_rates, "create_system_ssl_context", fake_ssl_context)
    monkeypatch.setattr(search_service, "create_system_ssl_context", fake_ssl_context)

    seen_verify: list[object] = []

    class FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            seen_verify.append(kwargs.get("verify"))

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def get(self, url, **kwargs):
            if url == "/api/tags":
                return SimpleNamespace(
                    status_code=200,
                    raise_for_status=lambda: None,
                    json=lambda: {"models": []},
                )
            return SimpleNamespace(
                status_code=200,
                raise_for_status=lambda: None,
                json=lambda: [{"base": "EUR", "quote": "USD", "rate": 1.1, "date": "2026-01-02"}],
            )

        async def post(self, url, **kwargs):
            return SimpleNamespace(
                status_code=200,
                raise_for_status=lambda: None,
                json=lambda: {"results": []},
            )

    monkeypatch.setattr(usage_rates.httpx2, "AsyncClient", FakeAsyncClient)
    monkeypatch.setattr(providers_service.httpx2, "AsyncClient", FakeAsyncClient)
    monkeypatch.setattr(search_service.httpx, "AsyncClient", FakeAsyncClient)

    async def scenario() -> None:
        rates = usage_rates.ExchangeRates(tmp_path / "rates.json")
        await rates.refresh()
        svc = providers_service.ProviderService(SimpleNamespace(list_connections=lambda: []), None)
        res = await svc.discover("ollama", base_url="http://127.0.0.1:11434")
        assert res["kind"] == "ollama"
        srch = search_service.SearchService(tmp_path / "search.json", AsyncMock(return_value="k"), None)
        await srch._tavily("q", "", "k", None)

    asyncio.run(scenario())
    assert len(seen_verify) >= 3
    assert all(item is sentinel_ctx for item in seen_verify)
    assert len(calls) >= 3


def test_agent_research_python_sets_headless_utf8_isolated_env(tmp_path: Path) -> None:
    async def scenario() -> None:
        async with agent(tmp_path, [AIMessage(content="ok")]) as (service, _):
            cid = service.store.create(WORKSPACE, model="model")["id"]
            turn = service.store.new_turn(cid, WORKSPACE, "check headless env")
            _, fs_middleware = await service.files.mount(turn)
            py_tool = next(t for t in research_tools(service, turn, fs_middleware) if t.name == "run_python")
            token = TOOL_CALL.set("call-headless-env")
            try:
                raw_report = await py_tool.ainvoke({
                    "code": (
                        "import json, os\n"
                        "print(json.dumps({"
                        "'MPLBACKEND': os.environ.get('MPLBACKEND'),"
                        "'PYTHONUTF8': os.environ.get('PYTHONUTF8'),"
                        "'PYTHONNOUSERSITE': os.environ.get('PYTHONNOUSERSITE')"
                        "}))\n"
                    )
                })
            finally:
                TOOL_CALL.reset(token)
            report = json.loads(raw_report)
            assert report["exitCode"] == 0
            observed = json.loads(report["stdout"].strip())
            assert observed == {
                "MPLBACKEND": "Agg",
                "PYTHONUTF8": "1",
                "PYTHONNOUSERSITE": "1",
            }

    asyncio.run(scenario())


def test_files_choices_and_bots_library_filter_os_metadata_and_skip_unreadable_dirs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        async with agent(tmp_path, [AIMessage(content="ok")]) as (service, _):
            ws_dir = Path(await service.ctx.platform.workspace_folder(WORKSPACE))
            (ws_dir / "visible.md").write_text("hello", encoding="utf-8")
            (ws_dir / ".DS_Store").write_bytes(b"meta")
            (ws_dir / "._visible.md").write_bytes(b"appledouble")
            (ws_dir / "Thumbs.db").write_bytes(b"thumbs")
            macosx = ws_dir / "__MACOSX"
            macosx.mkdir()
            (macosx / "ghost.md").write_text("ghost", encoding="utf-8")
            locked_dir = ws_dir / "locked_tcc"
            locked_dir.mkdir()
            (locked_dir / "secret.md").write_text("nope", encoding="utf-8")

            real_walk = os.walk

            def fake_walk(top, *args, onerror=None, **kwargs):
                for dirpath, dirnames, filenames in real_walk(top, *args, onerror=onerror, **kwargs):
                    if Path(dirpath).name == "locked_tcc":
                        if onerror is not None:
                            onerror(PermissionError("Operation not permitted"))
                        continue
                    yield dirpath, dirnames, filenames

            monkeypatch.setattr(os, "walk", fake_walk)
            orig_call = service.ctx.call

            async def fake_call(name: str, value: dict, *, workspace=None):
                if name in {"platform.signals.channels", "platform.notifications.channels"}:
                    return []
                return await orig_call(name, value, workspace=workspace)

            service.ctx.call = fake_call

            choices = await service.files.choices(WORKSPACE, "")
            paths = {item["path"] for item in choices}
            assert "/workspace/visible.md" in paths
            assert not any(".DS_Store" in p or "._visible.md" in p or "Thumbs.db" in p or "__MACOSX" in p for p in paths)
            assert "/workspace/locked_tcc/secret.md" not in paths

            lib = await bots_api.library(service.bots, WORKSPACE)
            kb_paths = {item["path"] for item in lib["knowledge"]}
            assert "/workspace/visible.md" in kb_paths
            assert not any(".DS_Store" in p or "._visible.md" in p or "Thumbs.db" in p or "__MACOSX" in p for p in kb_paths)
            assert "/workspace/locked_tcc/secret.md" not in kb_paths

    asyncio.run(scenario())
