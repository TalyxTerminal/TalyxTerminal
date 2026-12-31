"""Cold-start default instrument resolution for Chart.

Strictly uses Market public contracts (``market.instruments.get``, ``market.read_source``,
``market.read_watchlist``) with zero hardcoded exchanges or symbols inside Chart.
"""
from __future__ import annotations

import logging
import sqlite3

from talyx_sdk import ContractError

from .store import dumps

LOG = logging.getLogger(__name__)

PREF_KIND = "pref"
LAST_INSTRUMENT_PREFIX = "last_instrument:"
UNHEALTHY_SOURCE_STATES = frozenset({"failing", "not_configured", "unsubscribed", "off", "rate_limited"})
_MAX_WATCHLISTS_SCAN = 5


def _last_instrument_key(workspace: str) -> str:
    return f"{LAST_INSTRUMENT_PREFIX}{workspace}"


def record_last_instrument(store, workspace: str | None, instrument_id: str | None) -> None:
    """Persist a workspace's most recently used instrumentId without recording an undoable AI change."""
    if not workspace or not instrument_id or store is None:
        return
    pref_id = _last_instrument_key(workspace)
    try:
        store.write(
            "INSERT OR REPLACE INTO objects (kind, id, workspace, record) VALUES (?, ?, ?, ?)",
            (PREF_KIND, pref_id, workspace, dumps({"id": pref_id, "instrumentId": instrument_id})),
        )
    except (sqlite3.Error, OSError) as exc:
        LOG.debug("Could not persist Chart last_instrument preference for %s: %s", workspace, exc)


def load_last_instrument(store, workspace: str | None) -> str | None:
    """Load a workspace's most recently used instrumentId preference, if any."""
    if not workspace or store is None:
        return None
    try:
        record = store.object(PREF_KIND, _last_instrument_key(workspace))
    except (sqlite3.Error, OSError):
        return None
    if not isinstance(record, dict):
        return None
    value = record.get("instrumentId")
    return value if isinstance(value, str) and value.strip() else None


def _source_id_of(row: dict) -> str | None:
    source = row.get("source")
    if isinstance(source, dict) and isinstance(source.get("sourceId"), str) and source["sourceId"]:
        return source["sourceId"]
    sid = row.get("sourceId")
    return sid if isinstance(sid, str) and sid else None


def _is_source_unhealthy(row: dict) -> bool:
    return (not bool(row.get("enabled", True))) or str(row.get("state") or "") in UNHEALTHY_SOURCE_STATES


def _is_instrument_usable(instrument: dict, sources: dict[str, dict]) -> bool:
    """True unless Market reports all sources unhealthy or the instrument's direct venue source is disabled/failing."""
    if not sources:
        return True
    if all(_is_source_unhealthy(row) for row in sources.values()):
        return False
    venue = str(instrument.get("venueId") or "").strip().lower()
    if venue and venue in sources:
        return not _is_source_unhealthy(sources[venue])
    return True


async def _load_sources(market) -> dict[str, dict]:
    try:
        rows = await market.sources_list()
    except (ContractError, KeyError, TypeError):
        return {}
    out: dict[str, dict] = {}
    for row in rows:
        if isinstance(row, dict) and (sid := _source_id_of(row)) is not None:
            out[sid.lower()] = row
    return out


async def resolve_default_instrument(
    store,
    market,
    *,
    include_recent: bool,
    workspace: str | None,
) -> dict | None:
    """Resolve the default instrument strictly via Market public contracts:

    1. (interactive only, ``include_recent=True``) workspace's persisted last valid instrument,
       verified via ``market.instruments.get`` and ``market.read_source(view="list")``.
    2. First usable member from the workspace's watchlists via ``market.read_watchlist``.
    3. ``None`` -> full-chrome welcome canvas.
    """
    sources = await _load_sources(market)

    if include_recent:
        last_id = load_last_instrument(store, workspace)
        if last_id:
            try:
                matches = await market.matches([last_id])
            except (ContractError, KeyError, TypeError):
                matches = []
            match = matches[0] if matches else None
            if (
                isinstance(match, dict)
                and match.get("status") in ("found", "redirect")
                and isinstance(match.get("instrument"), dict)
                and _is_instrument_usable(match["instrument"], sources)
            ):
                return match["instrument"]

    try:
        watchlists = await market.watchlists_list(workspace)
    except (ContractError, KeyError, TypeError):
        return None
    for wl in watchlists[:_MAX_WATCHLISTS_SCAN]:
        wl_id = wl.get("id") if isinstance(wl, dict) else None
        if not isinstance(wl_id, str) or not wl_id:
            continue
        try:
            detail = await market.watchlist_one(workspace, wl_id, include_quotes=False)
        except (ContractError, KeyError, TypeError):
            continue
        for member in detail.get("members") or ():
            inst = member.get("instrument") if isinstance(member, dict) else None
            if isinstance(inst, dict) and _is_instrument_usable(inst, sources):
                return inst
    return None
