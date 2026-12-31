"""Regression tests for Chart macOS hardening & cold-start/first-screen root fixes (Q-3, Q-4, Q-6, Q-10, Q-15, M-P1-19, P2 #7)."""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
from talyx_sdk import ContractError
from talyx_sdk.process import Caller

from modules.chart.backend import actions, cold_start, entry, exports
from modules.chart.backend import bars as wire_bars
from modules.chart.backend.app import ChartApp
from modules.chart.backend.feeds import Feed, Hub
from modules.chart.backend.marketdata import Market as ChartMarket
from modules.chart.backend.pine.process import PineProcess
from modules.chart.backend.wire import DEFAULT_WINDOW, Empty
from tests.unit.chart.fake_market import BTC, ETH, FakeMarket, market_columns, series_of
from tests.unit.chart.test_pine_engine import bars

AI = SimpleNamespace(caller=Caller("platform", "w1", "ai", {"client": "test"}), workspace_id="w1")


def _us_stock(symbol: str = "AAPL") -> dict:
    return {
        "instrumentId": "vi2_" + "a" * 32,
        "identityVersion": 2,
        "venueId": "US",
        "symbol": symbol,
        "displaySymbol": symbol,
        "marketType": "spot",
        "assetClass": "equity",
        "contractOrientation": "none",
        "calendarId": "XNYS",
        "adjustmentEligible": True,
    }


def _source_row(source_id: str, name: str, *, state: str = "untested", enabled: bool = True) -> dict:
    return {
        "source": {"sourceId": source_id, "name": name},
        "state": state,
        "problem": None,
        "keyConfigured": None,
        "paid": False,
        "enabled": enabled,
        "openTarget": f"source:{source_id}",
    }


def test_q3_cold_start_resolution_order_and_welcome_mode(tmp_path: Path):
    async def scenario():
        aapl = _us_stock("AAPL")
        msft = {**_us_stock("MSFT"), "instrumentId": "vi2_" + "b" * 32}
        market = FakeMarket(instruments=(BTC, ETH, aapl, msft))
        market.sources = [
            _source_row("okx", "OKX", state="untested"),
            _source_row("yahoo", "Yahoo Finance", state="untested"),
        ]
        orig_call = market.call
        called_actions: list[str] = []

        async def tracked_call(name, value, workspace=None):
            called_actions.append(name)
            return await orig_call(name, value, workspace=workspace)

        market.call = tracked_call

        app = ChartApp(market, tmp_path / "data", tmp_path / "indicators")
        try:
            # 1) Empty watchlist & no workspace recent -> welcome canvas; ZERO search or coverage_bars calls.
            cold_empty = await app.cold_start("w1", Empty())
            assert cold_empty == {"instrument": None}
            assert "market.instruments.search" not in called_actions
            assert "market.read_coverage" not in called_actions

            # AI/programmatic write_chart(op="create") without symbol fails cleanly with invalid_input.
            with pytest.raises(ContractError) as exc_info:
                await actions.write_chart(app, {"operation": {"op": "create"}}, AI)
            assert exc_info.value.code == "invalid_input"
            assert exc_info.value.execution == "not_started"
            assert exc_info.value.effects == "none"

            # 2) Watchlist with healthy sources auto-opens first usable watchlist symbol;
            #    local coverage_bars (e.g. random CSV import) does NOT hijack default chart!
            market.coverage_rows = [
                {
                    "instrumentId": msft["instrumentId"],
                    "symbol": "MSFT",
                    "venue": "US",
                    "kind": "ohlcv",
                    "timeframe": "1d",
                    "rows": 500,
                    "source": "import:random_csv",
                    "status": "current",
                }
            ]
            market.add_watchlist(
                "w1",
                "Default",
                [{"id": "s1", "name": "", "members": [{"instrument": BTC}, {"instrument": aapl}]}],
            )
            cold_wl = await app.cold_start("w1", Empty())
            assert cold_wl["instrument"] is not None
            assert cold_wl["instrument"]["instrumentId"] == BTC["instrumentId"]
            assert "suggestions" not in cold_wl
            assert "market.read_coverage" not in called_actions

            created_wl = await actions.write_chart(app, {"operation": {"op": "create"}}, AI)
            assert app.charts.entry("w1", created_wl["chartId"]).document.instrument["instrumentId"] == BTC["instrumentId"]

            # 2b) When BTC's direct venue source (okx) is failing, skips BTC and picks AAPL.
            market.sources[0]["state"] = "failing"
            cold_skip = await app.cold_start("w1", Empty())
            assert cold_skip["instrument"] is not None
            assert cold_skip["instrument"]["instrumentId"] == aapl["instrumentId"]

            # 2c) When ALL sources are failing/unhealthy, returns None (welcome canvas) and create(None) fails cleanly.
            market.sources[1]["state"] = "not_configured"
            assert await app.cold_start("w1", Empty()) == {"instrument": None}
            with pytest.raises(ContractError) as exc_unhealthy:
                await actions.write_chart(app, {"operation": {"op": "create"}}, AI)
            assert exc_unhealthy.value.code == "invalid_input"

            # 3) Persisted last_instrument is strictly scoped per workspace and verified against source health.
            market.sources[0]["state"] = "working"
            market.sources[1]["state"] = "working"
            cold_start.record_last_instrument(app.store, "w1", ETH["instrumentId"])
            cold_w1 = await app.cold_start("w1", Empty())
            assert cold_w1["instrument"] is not None
            assert cold_w1["instrument"]["instrumentId"] == ETH["instrumentId"]
            # Another workspace ("w2") does NOT inherit "w1"'s last_instrument.
            assert await app.cold_start("w2", Empty()) == {"instrument": None}

            # When ETH's direct venue (okx) fails, w1 falls through to healthy watchlist member AAPL.
            market.sources[0]["state"] = "failing"
            cold_fb = await app.cold_start("w1", Empty())
            assert cold_fb["instrument"] is not None
            assert cold_fb["instrument"]["instrumentId"] == aapl["instrumentId"]
            assert "market.instruments.search" not in called_actions
            assert "market.read_coverage" not in called_actions
        finally:
            await app.close()

    asyncio.run(scenario())


def test_q4_market_records_forwards_unavailable_problem_message():
    async def scenario():
        class UnavailableMarketCtx:
            async def call(self, name, value, *, workspace=None):
                assert name == "market.instruments.get"
                return {
                    "items": [{
                        "symbol": "okx:BTC/USDT",
                        "status": "unavailable",
                        "problem": {"code": "source_unavailable", "message": "OKX endpoint blocked in this region"},
                    }],
                    "nextCursor": None,
                }

        client = ChartMarket(UnavailableMarketCtx())
        with pytest.raises(ContractError) as exc_info:
            await client.records(["okx:BTC/USDT"])
        assert exc_info.value.code == "unavailable"
        assert "OKX endpoint blocked in this region" in exc_info.value.message

    asyncio.run(scenario())


def test_q6_read_data_invalid_timeframe_fails_not_started_no_effects(tmp_path: Path):
    assert actions._validate_timeframe("1M") == "1mo"
    assert actions._validate_timeframe("1mo") == "1mo"
    assert actions._validate_timeframe("1y") == "1y"
    assert actions._validate_timeframe("7m") == "7m"

    async def scenario():
        market = FakeMarket()
        app = ChartApp(market, tmp_path / "data", tmp_path / "indicators")
        try:
            for bad_tf in ("not_a_tf", "7x", "0m", ""):
                with pytest.raises(ContractError) as exc_info:
                    await actions.read_data(
                        app,
                        {"symbol": "okx:BTC/USDT", "timeframe": bad_tf, "limit": 10},
                        AI,
                    )
                assert exc_info.value.code == "invalid_input"
                assert exc_info.value.execution == "not_started"
                assert exc_info.value.effects == "none"
        finally:
            await app.close()

    asyncio.run(scenario())


def test_feed_subscribe_uses_default_window_for_market_window_fill():
    async def scenario():
        market = FakeMarket()
        hub = Hub(ChartMarket(market))
        try:
            acquiring = asyncio.create_task(hub.acquire(BTC, series_of(BTC, "1m")))
            session = await market.session(BTC["instrumentId"])
            assert session.params["warmup"] == DEFAULT_WINDOW
            await acquiring
        finally:
            await hub.close()

    asyncio.run(scenario())


def test_jump_to_equity_intraday_range_preserves_full_warmup():
    """A 6-month 5m US equity range spans >50k wall-clock 5m slots, yet has far fewer actual session bars.
    jump_to must budget warmup from actual returned range bars rather than collapsing before_limit to 1."""
    async def scenario():
        aapl = _us_stock("AAPL")
        tf_ms = 5 * 60_000
        day_ms = 86_400_000
        # Build sparse weekday 5m bars across ~200 calendar days (~6.5 months -> >57,000 wall-clock 5m slots,
        # well above MAX_WINDOW=50,000, while containing only 200 actual bars in the range + 40 warmup bars before).
        base = 1_700_000_000_000
        warmup_rows = [
            {
                "time": base - (40 - i) * tf_ms,
                "closeTime": base - (39 - i) * tf_ms,
                "open": 100.0, "high": 101.0, "low": 99.0, "close": 100.5, "volume": 10.0,
            }
            for i in range(40)
        ]
        # 200 calendar days, 1 bar per day -> 200 actual trading bars across 200 days (>57,600 wall-clock 5m slots)
        range_rows = [
            {
                "time": base + d * day_ms,
                "closeTime": base + d * day_ms + tf_ms,
                "open": 101.0, "high": 102.0, "low": 100.0, "close": 101.5, "volume": 10.0,
            }
            for d in range(200)
        ]
        market = FakeMarket(instruments=(aapl,))
        market.older = warmup_rows + range_rows
        hub = Hub(ChartMarket(market))
        try:
            feed = Feed(hub, "equity-warmup", aapl, series_of(aapl, "5m"), start=None, skip_subscribe=True)
            target_ms = range_rows[0]["time"]
            end_ms = range_rows[-1]["time"]
            assert (end_ms - target_ms) // tf_ms > 50_000

            result = await feed.jump_to(target_ms, end_ms=end_ms, before_bars=3_000)
            assert result["clampedReason"] is None
            assert len(feed.columns["time"]) == len(warmup_rows) + len(range_rows)
            assert feed.columns["time"][0] == warmup_rows[0]["time"]
            assert feed.columns["time"][-1] == range_rows[-1]["time"]
        finally:
            await hub.close()

    asyncio.run(scenario())


def test_jump_to_weekend_range_does_not_kill_live_subscription(monkeypatch):
    """On weekends/holidays when Friday close < now_ms() - tf_ms, goto_range ending at the latest available bar
    must NOT falsely set has_more_after=True or terminate the live subscription."""
    async def scenario():
        aapl = _us_stock("AAPL")
        tf_ms = 60 * 60_000
        # Friday 20:00 UTC close; pretend "now" is Sunday 20:00 UTC (48 hours later).
        friday_last = 1_760_126_400_000
        sunday_now = friday_last + 48 * 3_600_000
        rows = [
            {
                "time": friday_last - (29 - i) * tf_ms,
                "closeTime": friday_last - (28 - i) * tf_ms,
                "open": 150.0, "high": 151.0, "low": 149.0, "close": 150.5, "volume": 100.0,
            }
            for i in range(30)
        ]
        monkeypatch.setattr("modules.chart.backend.feeds.now_ms", lambda: sunday_now)
        market = FakeMarket(instruments=(aapl,))
        market.older = rows
        hub = Hub(ChartMarket(market))
        try:
            feed = Feed(hub, "weekend-live", aapl, series_of(aapl, "1h"), start=None, skip_subscribe=True)
            result = await feed.jump_to(rows[10]["time"], end_ms=sunday_now)
            assert result["hasMoreAfter"] is False
            assert result["reattached"] is True
            assert feed.has_more_after is False
            assert feed.is_historical is False
            assert feed.subscription is not None
        finally:
            await hub.close()

    asyncio.run(scenario())


def test_backfill_close_range_preserves_live_window():
    """A small [to, end] range close to the live window extends smoothly without discarding live state."""
    async def scenario():
        market = FakeMarket()
        all_rows = bars(200, 1)
        market.older = all_rows
        hub = Hub(ChartMarket(market))
        try:
            feed = Feed(hub, "close-range", BTC, series_of(BTC, "1m"), start=None, cap=1_000, skip_subscribe=True)
            feed.columns = wire_bars.columns(market_columns(all_rows[-50:]))
            feed.has_more_before = True
            feed.has_more_after = False
            feed.mark_live_ready()

            res = await feed.backfill(to=all_rows[120]["time"], end=all_rows[180]["time"])
            assert res["loaded"] >= 30
            assert res["hasMoreAfter"] is False
            assert feed.has_more_after is False
            assert not feed.is_historical
            assert feed.columns["time"][0] <= all_rows[120]["time"]
            assert feed.columns["time"][-1] == all_rows[-1]["time"]

            # Once has_more_before=False (reached earliest bar), requesting a `to` far before first_t must be a 0-cost no-op.
            feed.has_more_before = False
            reads_before = len(market.reads)
            far_before_ipo = all_rows[0]["time"] - 365 * 86_400_000
            noop = await feed.backfill(to=far_before_ipo, end=all_rows[-1]["time"])
            assert noop["loaded"] == 0
            assert noop["reachedStart"] is True
            assert len(market.reads) == reads_before
            assert not feed.is_historical
        finally:
            await hub.close()

    asyncio.run(scenario())


def test_q15_backfill_range_loads_from_to_and_clamps_above_cap():
    async def scenario():
        market = FakeMarket()
        all_rows = bars(200, 1)
        market.older = all_rows
        hub = Hub(ChartMarket(market))
        try:
            # Cap at 60 bars to exercise MAX_WINDOW clamping fast and deterministically.
            feed = Feed(hub, "test-range", BTC, series_of(BTC, "1m"), start=None, cap=60, skip_subscribe=True)
            feed.columns = wire_bars.columns(market_columns(all_rows[-20:]))
            feed.has_more_before = True
            feed.ready.set()
            feed.whole.set()

            # Range within cap (40 bars: [140..180]): loads cleanly with clampedReason=None.
            within = await feed.backfill(to=all_rows[140]["time"], end=all_rows[180]["time"])
            assert within.get("clampedReason") is None
            assert feed.columns["time"][0] <= all_rows[140]["time"]
            assert feed.columns["time"][-1] >= all_rows[180]["time"]

            # Range exceeding cap (150 bars: [10..160] > cap=60): clamps to first 60 bars from start & sets clampedReason!
            clamped = await feed.backfill(to=all_rows[10]["time"], end=all_rows[160]["time"])
            assert clamped.get("clampedReason") is not None
            assert "60" in clamped["clampedReason"]
            assert len(feed.columns["time"]) == 60
            assert feed.columns["time"][0] == all_rows[10]["time"]
            assert feed.has_more_after is True
        finally:
            await hub.close()

    asyncio.run(scenario())


def test_m_p1_19_pine_process_close_graceful_before_terminate(tmp_path: Path, monkeypatch):
    async def scenario():
        class FakeStdin:
            def __init__(self, on_close):
                self._closed = False
                self._on_close = on_close

            def is_closing(self) -> bool:
                return self._closed

            def close(self) -> None:
                self._closed = True
                self._on_close()

        class FakeProc:
            def __init__(self, exits_on_eof: bool):
                self.returncode: int | None = None
                self._done = asyncio.Event()
                self._exits_on_eof = exits_on_eof
                self.stdin = FakeStdin(self._stdin_closed)

            def _stdin_closed(self) -> None:
                if self._exits_on_eof:
                    self.returncode = 0
                    self._done.set()

            async def wait(self) -> int:
                await self._done.wait()
                return self.returncode if self.returncode is not None else 0

        class FakeJob:
            def __init__(self, proc: FakeProc):
                self.proc = proc
                self.terminated = False
                self.closed = False

            def terminate(self) -> None:
                self.terminated = True
                self.proc.returncode = -9
                self.proc._done.set()

            async def ended(self) -> None:
                return

            def close(self) -> None:
                self.closed = True

        # 1) Graceful worker exits on stdin EOF -> job.terminate() MUST NOT be called.
        p_ok = PineProcess((), tmp_path / "ok.log", tmp_path / "f1", tmp_path / "p1", lambda _m: None, lambda: None)
        p_ok.process = FakeProc(exits_on_eof=True)
        p_ok.job = FakeJob(p_ok.process)
        await p_ok.close()
        assert p_ok.job.terminated is False
        assert p_ok.job.closed is True

        # 2) Hung worker ignores stdin EOF -> escalates to job.terminate() after timeout.
        import modules.chart.backend.pine.process as proc_mod
        monkeypatch.setattr(proc_mod, "GRACEFUL_CLOSE_SECONDS", 0.05)
        p_hung = PineProcess((), tmp_path / "hung.log", tmp_path / "f2", tmp_path / "p2", lambda _m: None, lambda: None)
        p_hung.process = FakeProc(exits_on_eof=False)
        p_hung.job = FakeJob(p_hung.process)
        await p_hung.close()
        assert p_hung.job.terminated is True
        assert p_hung.job.closed is True

    asyncio.run(scenario())


def test_m_p1_19_chart_shutdown_hook_closes_app_and_sound_player(tmp_path: Path, monkeypatch):
    async def scenario():
        market = FakeMarket()
        app_inst = ChartApp(market, tmp_path / "data", tmp_path / "indicators")
        sound_closed = {"count": 0}
        orig_sound_close = app_inst.sound_player.close

        def spy_sound_close():
            sound_closed["count"] += 1
            orig_sound_close()

        app_inst.sound_player.close = spy_sound_close
        monkeypatch.setattr(entry, "app", app_inst)

        class ClosingStream:
            name = "platform.workspace.changes"

            def __aiter__(self):
                return self

            async def __anext__(self):
                raise StopAsyncIteration

            async def close(self):
                return

        stream = ClosingStream()
        app_inst.watch_platform(stream, entry._follow_workspaces)
        await asyncio.gather(*(task for _, task in list(app_inst.platform_watches)), return_exceptions=True)

        assert app_inst._closed is True
        assert sound_closed["count"] >= 1
        assert entry.app is None
        count_after_first = sound_closed["count"]
        # Calling close() again is an idempotent no-op.
        await app_inst.close()
        assert sound_closed["count"] == count_after_first

        # R2-I5: Localized unavailable error (e.g. Chinese "TALYX 正在关闭") also triggers clean shutdown.
        app_zh = ChartApp(market, tmp_path / "data_zh", tmp_path / "indicators_zh")
        monkeypatch.setattr(entry, "app", app_zh)

        class LocalizedClosingStream:
            name = "platform.workspace.changes"

            def __aiter__(self):
                return self

            async def __anext__(self):
                raise ContractError("unavailable", "TALYX 正在关闭")

            async def close(self):
                return

        await entry._follow_workspaces(LocalizedClosingStream())
        assert app_zh._closed is True
        assert entry.app is None

    asyncio.run(scenario())


def test_p2_7_exports_publish_file_tolerates_metadata_dirs_and_oserror(tmp_path: Path, monkeypatch):
    folder = tmp_path / "exports"
    folder.mkdir()
    ds_store = folder / ".DS_Store"
    ds_store.write_bytes(b"meta")
    subdir = folder / "nested_dir"
    subdir.mkdir()
    locked = folder / "old_locked.csv"
    locked.write_text("a,b\n1,2\n", encoding="utf-8")

    old_ts = 1_000_000
    for item in (ds_store, subdir, locked):
        os.utime(item, (old_ts, old_ts))

    orig_unlink = Path.unlink

    def flaky_unlink(self: Path, *args, **kwargs):
        if self.name == "old_locked.csv":
            raise PermissionError("file in use")
        return orig_unlink(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", flaky_unlink)

    published = exports.publish_file(folder, "chart.csv", b"time,close\n1,100\n")
    assert Path(published["path"]).is_file()
    assert ds_store.exists()
    assert subdir.is_dir()
