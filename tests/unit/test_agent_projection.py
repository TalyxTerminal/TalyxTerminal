"""Unit tests for ProviderProjection thinking/model ordering, phase timestamps, and store cleanup."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

from langchain_core.messages import AIMessage, AIMessageChunk

from modules.agent.backend.projection import ProviderProjection
from modules.agent.backend.store import ConversationStore


class _FakeService:
    def __init__(self, store: ConversationStore):
        self.store = store
        self.emitted: list[dict] = []

    def runtime_card(self, turn, value):
        saved = self.store.card(turn["conversationId"], turn["id"], value)
        self.emitted.append(saved)
        return saved

    def context(self, turn, *, estimated, actual, window):
        return None


def _chunk(text: str = "", reasoning: str = "") -> SimpleNamespace:
    blocks = []
    if reasoning:
        blocks.append({"type": "reasoning", "reasoning": reasoning})
    if text:
        blocks.append({"type": "text", "text": text})
    msg = AIMessageChunk(content=blocks or "")
    return SimpleNamespace(message=msg)


def _llm_result(message: AIMessage) -> SimpleNamespace:
    return SimpleNamespace(generations=[[SimpleNamespace(message=message)]])


def test_projection_emits_thinking_before_model_and_skips_empty_model(tmp_path, monkeypatch):
    import modules.agent.backend.projection as proj_mod
    import modules.agent.backend.store as store_mod

    clock = [100.0]
    monkeypatch.setattr(proj_mod.time, "time", lambda: clock[0])
    monkeypatch.setattr(store_mod.time, "time", lambda: clock[0])

    store = ConversationStore(tmp_path)
    conv = store.create("ws-1", title="Projection test")
    turn = store.new_turn(conv["id"], "ws-1", "Hello?")
    service = _FakeService(store)
    projection = ProviderProjection(service, turn, window=128000)

    async def scenario():
        meta = {"turnId": turn["id"]}
        await projection.on_chat_model_start({}, [], run_id="run-1", metadata=meta)

        # First reasoning token flushes immediately without creating an empty model card.
        clock[0] = 101.0
        await projection.on_llm_new_token("", run_id="run-1", chunk=_chunk(reasoning="First thought. "))
        assert [c["id"] for c in service.emitted] == ["thinking_run-1"]
        assert service.emitted[-1]["startedAt"] == 101.0
        assert service.emitted[-1]["finishedAt"] is None
        assert service.emitted[-1]["modelRunId"] == "run-1"

        # Whitespace-only token does not terminate thinking or emit a blank model card.
        clock[0] = 101.2
        await projection.on_llm_new_token("\n\n", run_id="run-1", chunk=_chunk(text="\n\n"))
        assert all(not c["id"].startswith("model_") for c in service.emitted)
        assert service.emitted[-1]["finishedAt"] is None

        # First non-whitespace text token flushes immediately, closes thinkingFinishedAt, and emits thinking before model.
        clock[0] = 102.5
        service.emitted.clear()
        await projection.on_llm_new_token("Hello", run_id="run-1", chunk=_chunk(text="Hello"))
        assert [c["id"] for c in service.emitted] == ["thinking_run-1", "model_run-1"]
        thinking_card, model_card = service.emitted
        assert thinking_card["startedAt"] == 101.0
        assert thinking_card["finishedAt"] == 102.5
        assert thinking_card["orderKey"] < model_card["orderKey"]
        step = model_card["steps"][0]
        assert step["startedAt"] == 102.5
        assert step["finishedAt"] is None
        assert step["state"] == "running"
        assert step["details"]["text"] == "\n\nHello"
        assert step["details"]["hasToolCalls"] is False
        assert step["details"]["modelRunId"] == "run-1"

        # Finalize on_llm_end.
        clock[0] = 104.0
        final_msg = AIMessage(
            id="ai-1",
            content=[
                {"type": "reasoning", "reasoning": "First thought. Done."},
                {"type": "text", "text": "Hello there!"},
            ],
        )
        service.emitted.clear()
        await projection.on_llm_end(_llm_result(final_msg), run_id="run-1")
        assert [c["id"] for c in service.emitted] == ["thinking_run-1", "model_run-1"]
        assert service.emitted[0]["finishedAt"] == 102.5
        assert service.emitted[1]["steps"][0]["state"] == "completed"
        assert service.emitted[1]["steps"][0]["finishedAt"] == 104.0
        assert service.emitted[1]["steps"][0]["details"]["hasToolCalls"] is False
        assert projection.completed["ai-1"]["modelStepId"] == "run-1"

    asyncio.run(scenario())
    store.close()


def test_projection_skips_model_card_on_tool_only_call_and_marks_has_tool_calls(tmp_path, monkeypatch):
    import modules.agent.backend.projection as proj_mod
    import modules.agent.backend.store as store_mod

    clock = [200.0]
    monkeypatch.setattr(proj_mod.time, "time", lambda: clock[0])
    monkeypatch.setattr(store_mod.time, "time", lambda: clock[0])

    store = ConversationStore(tmp_path)
    conv = store.create("ws-1", title="Tool call test")
    turn = store.new_turn(conv["id"], "ws-1", "Check quote")
    service = _FakeService(store)
    projection = ProviderProjection(service, turn, window=128000)

    async def scenario():
        meta = {"turnId": turn["id"]}
        # Round 1: reasoning + tool call only (no text) -> zero model card ever created.
        await projection.on_chat_model_start({}, [], run_id="run-tool-only", metadata=meta)
        clock[0] = 201.0
        await projection.on_llm_new_token("", run_id="run-tool-only", chunk=_chunk(reasoning="Need quote"))
        clock[0] = 202.0
        msg1 = AIMessage(
            id="ai-tool-1",
            content=[{"type": "reasoning", "reasoning": "Need quote"}],
            tool_calls=[{"id": "call-1", "name": "talyx_call_action", "args": {"name": "market.quote", "input": {}}}],
        )
        await projection.on_llm_end(_llm_result(msg1), run_id="run-tool-only")
        assert all(not c["id"].startswith("model_") for c in service.emitted)
        assert service.emitted[-1]["id"] == "thinking_run-tool-only"
        assert service.emitted[-1]["finishedAt"] == 202.0

        # Round 2: reasoning + intro commentary + tool call -> model card carries hasToolCalls=True.
        service.emitted.clear()
        clock[0] = 205.0
        await projection.on_chat_model_start({}, [], run_id="run-with-prose", metadata=meta)
        clock[0] = 206.0
        msg2 = AIMessage(
            id="ai-tool-2",
            content=[
                {"type": "reasoning", "reasoning": "Also check bars"},
                {"type": "text", "text": "Fetching historical bars now."},
            ],
            tool_calls=[{"id": "call-2", "name": "talyx_call_action", "args": {"name": "market.bars", "input": {}}}],
        )
        await projection.on_llm_end(_llm_result(msg2), run_id="run-with-prose")
        assert [c["id"] for c in service.emitted] == ["thinking_run-with-prose", "model_run-with-prose"]
        assert service.emitted[1]["steps"][0]["details"]["hasToolCalls"] is True

    asyncio.run(scenario())
    store.close()


def test_projection_error_and_store_cancellation_close_open_thinking_card(tmp_path, monkeypatch):
    import modules.agent.backend.projection as proj_mod
    import modules.agent.backend.store as store_mod

    clock = [300.0]
    monkeypatch.setattr(proj_mod.time, "time", lambda: clock[0])
    monkeypatch.setattr(store_mod.time, "time", lambda: clock[0])

    store = ConversationStore(tmp_path)
    conv = store.create("ws-1", title="Error and cancel test")
    turn1 = store.new_turn(conv["id"], "ws-1", "Fail mid-thought")
    service = _FakeService(store)
    projection = ProviderProjection(service, turn1, window=128000)

    async def scenario():
        await projection.on_chat_model_start({}, [], run_id="run-err", metadata={"turnId": turn1["id"]})
        clock[0] = 301.0
        await projection.on_llm_new_token("", run_id="run-err", chunk=_chunk(reasoning="Working..."))
        clock[0] = 303.0
        service.emitted.clear()
        await projection.on_llm_error(RuntimeError("upstream"), run_id="run-err")
        assert [c["id"] for c in service.emitted] == ["thinking_run-err"]
        assert service.emitted[0]["finishedAt"] == 303.0

    asyncio.run(scenario())

    # Turn cancelled while thinking card still open -> store.state closes finishedAt.
    turn2 = store.new_turn(conv["id"], "ws-1", "Cancel mid-thought")
    store.state(turn2["id"], "running")
    clock[0] = 310.0
    store.card(conv["id"], turn2["id"], {
        "id": "thinking_cancel",
        "type": "thinking",
        "text": "Still reasoning",
        "startedAt": 310.0,
        "finishedAt": None,
    })
    clock[0] = 314.0
    store.state(turn2["id"], "cancelled")
    cards = store.read(conv["id"], "ws-1")["cards"]
    thinking = next(c for c in cards if c["id"] == "thinking_cancel")
    assert thinking["finishedAt"] == 314.0

    # Turn completed with legacy thinking card omitting finishedAt key -> store.state still closes finishedAt.
    turn3 = store.new_turn(conv["id"], "ws-1", "Complete with unclosed thinking")
    store.state(turn3["id"], "running")
    clock[0] = 320.0
    store.card(conv["id"], turn3["id"], {
        "id": "thinking_legacy_missing",
        "type": "thinking",
        "text": "Legacy reasoning",
        "startedAt": 320.0,
    })
    clock[0] = 325.0
    store.state(turn3["id"], "completed")
    cards3 = store.read(conv["id"], "ws-1")["cards"]
    thinking3 = next(c for c in cards3 if c["id"] == "thinking_legacy_missing")
    assert thinking3["finishedAt"] == 325.0
    store.close()


def test_projection_closes_thinking_and_flags_tool_calls_on_streaming_tool_call_chunks(tmp_path, monkeypatch):
    import modules.agent.backend.projection as proj_mod
    import modules.agent.backend.store as store_mod
    from modules.agent.backend.bots.api import _is_no_reply_card

    clock = [400.0]
    monkeypatch.setattr(proj_mod.time, "time", lambda: clock[0])
    monkeypatch.setattr(store_mod.time, "time", lambda: clock[0])

    store = ConversationStore(tmp_path)
    conv = store.create("ws-1", title="Tool chunk streaming")
    turn = store.new_turn(conv["id"], "ws-1", "Write script")
    service = _FakeService(store)
    projection = ProviderProjection(service, turn, window=128000)

    async def scenario():
        meta = {"turnId": turn["id"]}
        await projection.on_chat_model_start({}, [], run_id="run-tc", metadata=meta)
        # Whitespace-only reasoning does not emit a blank thinking card.
        clock[0] = 400.5
        await projection.on_llm_new_token("", run_id="run-tc", chunk=_chunk(reasoning="   \n"))
        assert service.emitted == []

        clock[0] = 401.0
        await projection.on_llm_new_token("", run_id="run-tc", chunk=_chunk(reasoning="Plan script"))
        clock[0] = 402.0
        await projection.on_llm_new_token("Writing script now.", run_id="run-tc", chunk=_chunk(text="Writing script now."))
        assert service.emitted[-1]["steps"][0]["details"]["hasToolCalls"] is False

        # Tool call chunks begin streaming -> immediately sets hasToolCalls=True before on_llm_end.
        service.emitted.clear()
        clock[0] = 403.0
        tc_chunk = SimpleNamespace(
            message=AIMessageChunk(
                content="",
                tool_call_chunks=[{"name": "write_file", "args": "{\"path\":", "id": "call-1", "index": 0}],
            )
        )
        await projection.on_llm_new_token("", run_id="run-tc", chunk=tc_chunk)
        model_card = next(c for c in service.emitted if c["id"] == "model_run-tc")
        assert model_card["steps"][0]["details"]["hasToolCalls"] is True

        # Tool-only call after reasoning closes thinkingFinishedAt as soon as tool_call_chunks arrive.
        service.emitted.clear()
        clock[0] = 410.0
        await projection.on_chat_model_start({}, [], run_id="run-tc2", metadata=meta)
        clock[0] = 411.0
        await projection.on_llm_new_token("", run_id="run-tc2", chunk=_chunk(reasoning="Calling tool"))
        clock[0] = 412.5
        service.emitted.clear()
        await projection.on_llm_new_token("", run_id="run-tc2", chunk=tc_chunk)
        assert [c["id"] for c in service.emitted] == ["thinking_run-tc2"]
        assert service.emitted[0]["finishedAt"] == 412.5

    asyncio.run(scenario())
    store.close()

    # Bot thread NO_REPLY guard strips both NO_REPLY assistant answers and matching/literal NO_REPLY model cards.
    assert _is_no_reply_card({"type": "answer", "role": "assistant", "text": "NO_REPLY"}, set()) is True
    assert _is_no_reply_card(
        {"id": "model_r1", "type": "process_group", "steps": [{"id": "r1", "details": {"text": "NO_REPLY"}}]},
        set(),
    ) is True
    assert _is_no_reply_card(
        {"id": "model_r2", "type": "process_group", "steps": [{"id": "r2", "details": {"text": "something"}}]},
        {"r2"},
    ) is True
    assert _is_no_reply_card(
        {"id": "model_r3", "type": "process_group", "steps": [{"id": "r3", "details": {"text": "No reply needed."}}]},
        set(),
    ) is False
