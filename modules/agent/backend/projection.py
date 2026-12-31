"""Provider-neutral process/thinking data; only the final agent reply is an answer."""

from __future__ import annotations

import contextvars
import time

from langchain_core.callbacks import AsyncCallbackHandler
from langchain_core.messages import AIMessage, AIMessageChunk
from talyx_sdk.i18n import t

from .children import CHILD
from .providers import project_message

SUMMARIZING = contextvars.ContextVar("agent_summarizing", default=False)


class ProviderProjection(AsyncCallbackHandler):
    raise_error = True

    def __init__(self, service, turn, window):
        self.service, self.turn, self.window = service, turn, window
        self.running = {}
        self.completed = {}

    async def on_chat_model_start(self, serialized, messages, *, run_id, metadata=None, **kwargs):
        if SUMMARIZING.get():
            return
        if metadata is None or (metadata.get("turnId"), metadata.get("childRunId")) != (
            self.turn["id"], self.turn.get("childRunId")
        ):
            return
        owner = CHILD.get() or self.turn
        self.running[str(run_id)] = {
            "turn": owner,
            "startedAt": time.time(),
            "thinkingStartedAt": None,
            "thinkingFinishedAt": None,
            "textStartedAt": None,
            "hasToolCalls": False,
            "text": "",
            "reasoning": "",
            "lastEmitted": 0.0,
        }

    async def on_llm_new_token(self, token, *, run_id, chunk=None, **kwargs):
        record = self.running.get(str(run_id))
        if record is None:
            return
        now = time.time()
        had_reasoning = bool(record["reasoning"].strip())
        had_text = bool(record["text"].strip())
        phase_changed = False
        if chunk is not None:
            message = chunk.message
            for block in message.content_blocks:
                if block["type"] == "reasoning" and "reasoning" in block and block["reasoning"]:
                    record["reasoning"] += block["reasoning"]
            if isinstance(message, AIMessageChunk) and (message.tool_call_chunks or message.tool_calls):
                if not record["hasToolCalls"]:
                    record["hasToolCalls"] = True
                    if record["reasoning"].strip() and record["thinkingFinishedAt"] is None:
                        record["thinkingFinishedAt"] = now
                    phase_changed = True
        if token:
            record["text"] += token
        has_reasoning = bool(record["reasoning"].strip())
        has_text = bool(record["text"].strip())
        if has_reasoning and not had_reasoning:
            record["thinkingStartedAt"] = now
            phase_changed = True
        if has_text and not had_text:
            record["textStartedAt"] = now
            if has_reasoning and record["thinkingFinishedAt"] is None:
                record["thinkingFinishedAt"] = now
            phase_changed = True
        if not has_reasoning and not has_text:
            return
        if phase_changed or now - record["lastEmitted"] >= .15:
            self._process(str(run_id), record, "running")
            record["lastEmitted"] = now

    def _process(self, run_id, record, state):
        now = time.time()
        if record["reasoning"].strip():
            thinking_started = record["thinkingStartedAt"] if record["thinkingStartedAt"] is not None else record["startedAt"]
            thinking_finished = record["thinkingFinishedAt"]
            if thinking_finished is None and state != "running":
                thinking_finished = now
            self.service.runtime_card(record["turn"], {
                "id": "thinking_" + run_id,
                "type": "thinking",
                "text": record["reasoning"],
                "startedAt": thinking_started,
                "finishedAt": thinking_finished,
                "modelRunId": run_id,
            })
        if record["text"].strip():
            text_started = record["textStartedAt"] if record["textStartedAt"] is not None else record["startedAt"]
            self.service.runtime_card(record["turn"], {
                "id": "model_" + run_id,
                "type": "process_group",
                "title": t("Composing response"),
                "steps": [{
                    "id": run_id,
                    "title": t("Model response"),
                    "state": state,
                    "startedAt": text_started,
                    "finishedAt": now if state != "running" else None,
                    "details": {
                        "text": record["text"],
                        "hasToolCalls": record["hasToolCalls"],
                        "modelRunId": run_id,
                    },
                }],
            })

    async def on_llm_end(self, response, *, run_id, **kwargs):
        record = self.running.pop(str(run_id), None)
        if record is None:
            return
        now = time.time()
        message = response.generations[0][0].message
        projected = project_message(message)
        record["text"] = projected["text"]
        record["hasToolCalls"] = isinstance(message, AIMessage) and bool(message.tool_calls)
        reasoning = "\n".join(
            block["reasoning"]
            for block in projected["contentBlocks"]
            if block["type"] == "reasoning" and "reasoning" in block
        )
        if reasoning.strip():
            record["reasoning"] = reasoning
            if record["thinkingStartedAt"] is None:
                record["thinkingStartedAt"] = record["startedAt"]
            if record["thinkingFinishedAt"] is None:
                record["thinkingFinishedAt"] = now
        if record["text"].strip() and record["textStartedAt"] is None:
            record["textStartedAt"] = record["thinkingFinishedAt"] if record["thinkingFinishedAt"] is not None else record["startedAt"]
        self._process(str(run_id), record, "completed")
        self.completed[message.id] = {**projected, "modelStepId": str(run_id)}
        owner = record["turn"]
        usage = projected["usage"]
        if usage is not None:
            window = self.service.catalogue.resolve(owner["modelId"])["contextWindow"] if "childRunId" in owner else self.window
            self.service.context(owner, estimated=None, actual=usage["input_tokens"], window=window)

    async def on_llm_error(self, error, *, run_id, **kwargs):
        record = self.running.pop(str(run_id), None)
        if record is not None:
            if record["reasoning"].strip() and record["thinkingFinishedAt"] is None:
                record["thinkingFinishedAt"] = time.time()
            self._process(str(run_id), record, "failed")
