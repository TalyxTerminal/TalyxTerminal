"""Unified previous-session-close reference price shared by Quotes and Board services.

Single source of truth for daily change reference prices:
- Strictly selects the latest valid closed daily bar whose open timestamp is strictly earlier than
  the current trading session open for ``as_of_ns`` on ``instrument["calendarId"]``.
- Never uses blind ``closes[-2]`` indexing, ``00:00Z`` intraday open prices, or futures proxies.
- For split/dividend-eligible equities and funds, maps the prior session close into ``as_of_ns``'s
  raw price space via corporate-action multipliers so ex-date quotes remain consistent.
- On cold start when a Dukascopy-covered FX / precious-metal instrument lacks local ``1d`` history,
  performs a TTL-deduplicated lightweight 14-day Dukascopy ``1d`` fill into ``SeriesStore``.
"""

from __future__ import annotations

import asyncio
import logging
import time
from decimal import Decimal, InvalidOperation
from typing import Any

import numpy as np

from . import bars, calendars
from .common import DAY_NS, MarketError, default_session_scope_for, now_ns
from .routing import in_worker
from .sources.precious import canonical_precious_code, precious_price_decimals
from .store import SeriesKey, Spans

logger = logging.getLogger(__name__)

_COLD_FETCH_TTL_SECONDS = 120.0
_COLD_FETCH_DAYS = 14
_MAX_HOLIDAY_BRIDGE_SESSIONS = 3


def current_session_bounds_ns(calendar_id: str, as_of_ns: int) -> tuple[int, int]:
    """Return ``[session_open_ns, next_session_open_ns)`` for the trading day containing ``as_of_ns``."""
    cal_id = str(calendar_id or "24_7")
    day = calendars.trading_day(cal_id, np.asarray([int(as_of_ns)], dtype=np.int64))
    opens = calendars.local_midnight(cal_id, day)
    next_opens = calendars.local_midnight(cal_id, day + np.timedelta64(1, "D"))
    return int(opens[0]), int(next_opens[0])


def current_session_open_ns(calendar_id: str, as_of_ns: int) -> int:
    """Return the UTC nanosecond open of the trading session containing ``as_of_ns``."""
    return current_session_bounds_ns(calendar_id, as_of_ns)[0]


def _is_immediately_preceding_session(
    store: Any,
    daily_key: SeriesKey,
    cal_id: str,
    prev_time: int,
    session_start: int,
) -> bool:
    """Verify ``prev_time`` belongs to the immediately preceding trading session (never a stale bar)."""
    expected = calendars.last_bar_opening_before(
        cal_id, "1d", session_start - 30 * DAY_NS, session_start
    )
    if expected is None:
        return False
    expected_open = expected[0]
    days = calendars.trading_day(cal_id, np.asarray([prev_time, expected_open], dtype=np.int64))
    if days[0] == days[1]:
        return True
    if days[0] > days[1]:
        return False
    # Rule calendars (e.g. FX_24_5) list every Mon-Fri without bank-holiday exclusions (Christmas,
    # New Year, Good Friday). Only bridge <= 3 intervening sessions when the local pointer explicitly
    # proves those sessions were already fetched and confirmed empty by the source.
    if (session_start - prev_time) > 21 * DAY_NS:
        return False
    gap_opens, gap_closes = calendars.bar_grid(
        cal_id, "1d", prev_time + 1, session_start, limit=_MAX_HOLIDAY_BRIDGE_SESSIONS + 1
    )
    if not len(gap_opens) or len(gap_opens) > _MAX_HOLIDAY_BRIDGE_SESSIONS:
        return False
    pointer = store.pointer(daily_key)
    if not pointer:
        return False
    spans = pointer.get("spans") or []
    return all(
        not Spans.missing(spans, int(o), int(c))
        for o, c in zip(gap_opens.tolist(), gap_closes.tolist(), strict=True)
    )


def previous_close(
    store: Any,
    actions: Any,
    instrument: dict[str, Any],
    as_of_ns: int,
) -> tuple[float, int] | None:
    """Return ``(prev_close_raw_equiv, bar_open_ns)`` for the immediately preceding trading session.

    Reads the instrument's local ``1d`` series from ``SeriesStore`` and picks the latest finite,
    positive daily close whose bar ``time < session_open_ns``. Returns ``None`` if the latest local
    bar is stale (older than the immediately preceding session on ``instrument["calendarId"]``).
    For equities/funds with corporate actions between that bar and ``session_open_ns``, scales the
    prior close into the current session's raw price space so ``last - prev`` matches the adjusted
    percentage return.
    """
    inst_id = instrument.get("instrumentId")
    if not inst_id:
        return None
    cal_id = str(instrument.get("calendarId") or "24_7")
    session_start = current_session_open_ns(cal_id, int(as_of_ns))
    daily_key = SeriesKey(inst_id, "ohlcv", "last", default_session_scope_for(instrument), "1d")
    cols = store.last_rows(daily_key, session_start, 5)
    if not cols or not len(cols.get("close", ())):
        return None
    times = np.asarray(cols["time"], dtype=np.int64)
    closes = np.asarray(cols["close"], dtype=np.float64)
    valid = (times < session_start) & np.isfinite(closes) & (closes > 0.0)
    if not valid.any():
        return None
    idx = int(np.flatnonzero(valid)[-1])
    prev_time = int(times[idx])
    if not _is_immediately_preceding_session(store, daily_key, cal_id, prev_time, session_start):
        return None
    prev_raw = float(closes[idx])

    # Map split/dividend-eligible equities and funds into the current session's raw price space.
    if (
        actions is not None
        and instrument.get("identityVersion") != 1
        and instrument.get("assetClass") in ("equity", "fund", None)
    ):
        ev_t, ev_r, ev_d = actions.factors(inst_id, daily_key, cal_id, prev_time, session_start + 1)
        if len(ev_t):
            probe_times = np.asarray([prev_time, session_start], dtype=np.int64)
            p_mult, _ = bars.multipliers(probe_times, ev_t, ev_r, ev_d, "split_dividend", "latest")
            m_prev, m_cur = float(p_mult[0]), float(p_mult[1])
            if np.isfinite(m_prev) and np.isfinite(m_cur) and m_cur > 0.0 and m_prev > 0.0:
                prev_raw = float(bars.round_adjusted(np.asarray([prev_raw * (m_prev / m_cur)]))[0])

    return prev_raw, prev_time


def _store_versions(market: Any) -> tuple[int, int]:
    store_ver = int(market.store.version)
    actions_ver = int(market.actions.documents.version) if market.actions is not None else 0
    return store_ver, actions_ver


def lookup_cached_previous_close(
    market: Any,
    instrument: dict[str, Any],
    as_of_ns: int,
) -> tuple[bool, tuple[float, int] | None]:
    """O(1) in-memory cache lookup on ``market._ref_close_cache``. Returns ``(hit, value)``."""
    inst_id = instrument.get("instrumentId")
    if not inst_id:
        return True, None
    cached = market._ref_close_cache.get(inst_id)
    if cached is None:
        return False, None
    s_open, s_next, store_ver, actions_ver, value = cached
    cur_store_ver, cur_actions_ver = _store_versions(market)
    if s_open <= as_of_ns < s_next and store_ver == cur_store_ver and actions_ver == cur_actions_ver:
        return True, value
    return False, None


def previous_close_cached(
    market: Any,
    instrument: dict[str, Any],
    as_of_ns: int,
) -> tuple[float, int] | None:
    """Resolve ``previous_close`` with per-``Market`` session & store-version caching."""
    hit, cached = lookup_cached_previous_close(market, instrument, as_of_ns)
    if hit:
        return cached
    inst_id = instrument.get("instrumentId")
    if not inst_id:
        return None
    cal_id = str(instrument.get("calendarId") or "24_7")
    s_open, s_next = current_session_bounds_ns(cal_id, int(as_of_ns))
    store_ver, actions_ver = _store_versions(market)
    value = previous_close(market.store, market.actions, instrument, as_of_ns)
    if _store_versions(market) == (store_ver, actions_ver):
        market._ref_close_cache[inst_id] = (s_open, s_next, store_ver, actions_ver, value)
    return value


async def ensure_precious_previous_close(
    market: Any,
    instrument: dict[str, Any],
    as_of_ns: int,
    *,
    timeout: float = 8.0,
) -> tuple[float, int] | None:
    """Resolve ``previous_close`` via per-Market cache, triggering one TTL-deduped 14-day Dukascopy ``1d`` fill on cold start."""
    hit, cached = lookup_cached_previous_close(market, instrument, as_of_ns)
    if hit:
        if cached is not None:
            return cached
    else:
        found = await in_worker(previous_close_cached, market, instrument, as_of_ns)
        if found is not None:
            return found

    venue = str(instrument.get("venueId") or "").upper()
    code = canonical_precious_code(str(instrument.get("symbol") or "")) if venue == "FX" else None
    if code is None:
        return None
    duk_entry = market.registry.entries.get("dukascopy")
    if duk_entry is None or not market.registry.usable(duk_entry):
        return None

    inst_id = str(instrument.get("instrumentId") or code)
    attempts = market._cold_fetch_attempts
    inflight_map = market._cold_fetch_inflight
    now_mono = time.monotonic()
    last_try = attempts.get(inst_id)
    if last_try is not None and (now_mono - last_try) < _COLD_FETCH_TTL_SECONDS:
        inflight = inflight_map.get(inst_id)
        if inflight is not None and not inflight.done():
            try:
                await asyncio.wait_for(asyncio.shield(inflight), timeout=timeout)
            except (TimeoutError, MarketError, OSError, RuntimeError):
                pass
            return await in_worker(previous_close_cached, market, instrument, as_of_ns)
        return None

    async def _fill_recent_1d() -> None:
        from vocabulary.instruments import MarketInstrument, ohlcv_series

        try:
            model = MarketInstrument.from_wire(instrument)
            series = ohlcv_series(model, "1d", adjustment="raw")
            end_ns = max(int(as_of_ns), now_ns())
            start_ns = max(0, end_ns - _COLD_FETCH_DAYS * DAY_NS)
            plan = await in_worker(market.data.plan, instrument, series, start_ns, environment="production")
            if plan.source_id is None:
                return
            await market.data.fill(plan, start_ns, end_ns, limit=6)
        except (MarketError, OSError, TimeoutError, ValueError, RuntimeError) as exc:
            logger.debug("Cold-start 14d Dukascopy 1d fill for %s skipped: %s", code, exc)

    attempts[inst_id] = now_mono
    task = inflight_map.get(inst_id)
    if task is None or task.done():
        task = asyncio.ensure_future(_fill_recent_1d())
        inflight_map[inst_id] = task

        def _cleanup_inflight(
            done_task: asyncio.Task[None],
            k: str = inst_id,
            m: dict[str, asyncio.Task[None]] = inflight_map,
        ) -> None:
            if m.get(k) is done_task:
                m.pop(k, None)

        task.add_done_callback(_cleanup_inflight)
    try:
        await asyncio.wait_for(asyncio.shield(task), timeout=timeout)
    except (TimeoutError, MarketError, OSError, RuntimeError):
        pass
    return await in_worker(previous_close_cached, market, instrument, as_of_ns)


def _fmt_decimal(value: Decimal) -> str:
    text = format(value.normalize(), "f")
    return "0" if text in ("-0", "-0.0") else text


def enrich_quote_with_previous_close(
    quote: dict[str, Any],
    instrument: dict[str, Any],
    prev_close: float,
) -> dict[str, Any]:
    """Populate missing ``change``, ``changePercent``, and ``changeBasis`` on an internal quote dict."""
    if quote.get("change") is not None and quote.get("changePercent") is not None:
        return quote
    raw_price = quote.get("price") or quote.get("last")
    if raw_price is None or prev_close <= 0.0:
        return quote
    try:
        price_d = Decimal(str(raw_price))
        prev_d = Decimal(str(prev_close))
    except (InvalidOperation, ValueError):
        return quote
    if prev_d <= 0:
        return quote
    code = canonical_precious_code(str(instrument.get("symbol") or "")) if str(instrument.get("venueId") or "").upper() == "FX" else None
    dp = precious_price_decimals(code) if code else 4
    change_d = (price_d - prev_d).quantize(Decimal(10) ** -dp)
    pct_d = ((price_d - prev_d) / prev_d * Decimal("100")).quantize(Decimal("0.01"))
    updated = dict(quote)
    updated["change"] = _fmt_decimal(change_d)
    updated["changePercent"] = _fmt_decimal(pct_d)
    updated["changeBasis"] = "previous_session_close"
    return updated


def clear_cold_fetch_cache(market: Any | None = None) -> None:
    """Clear per-Market reference-close and cold-fetch caches for tests."""
    if market is not None:
        market._cold_fetch_attempts.clear()
        market._ref_close_cache.clear()
