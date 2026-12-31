"""Regression tests for macOS hardening, Market QA fixes, Dukascopy/XAUUSD invariants,
board honesty, NasdaqTrader multi-channel fallback, crypto oiCoin, and memory governance."""

from __future__ import annotations

import asyncio
import json
import struct
import threading
import time
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from talyx_sdk.errors import ContractError

from modules.market.backend import bars, calendars, library, reference_close
from modules.market.backend.app import Market
from modules.market.backend.common import DAY_NS, NS, MarketError, now_ns
from modules.market.backend.crypto_aggregate_parts.history import compute_local_sum_aggregate_series
from modules.market.backend.data_plan import Planner
from modules.market.backend.entry import module as market_module
from modules.market.backend.public_inputs import (
    Downloads,
    RunScreen,
    ScreenCondition,
    ScreenScopeInput,
    WriteScreen,
    WriteWatchlist,
)
from modules.market.backend.public_results import Download, Match, QuoteItem
from modules.market.backend.sources import crypto_live, mt5_service_client
from modules.market.backend.sources.base import Source, Target, coverage, row
from modules.market.backend.sources.crypto import CryptoSource
from modules.market.backend.sources.listings import (
    SEC_EXCHANGE_TICKERS_URL,
    NasdaqListings,
    _clean_directory_text,
    _parse_sec_exchange_tickers,
)
from modules.market.backend.sources.precious import DukascopySource, combine_bid_ask_candles
from modules.market.backend.sources.tencent import parse_tencent_quotes
from modules.market.backend.store import SeriesKey, SeriesStore
from vocabulary.instruments import MarketInstrument, ohlcv_series


class _LocalHttpServer:
    def __init__(self, routes: dict[str, tuple[int, str, bytes]]) -> None:
        self.routes = routes
        self.requests: list[tuple[str, dict[str, str]]] = []
        self._srv: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def __enter__(self) -> _LocalHttpServer:
        parent = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                path_only = self.path.split("?", 1)[0]
                parent.requests.append((self.path, dict(self.headers.items())))
                status, ctype, body = parent.routes.get(
                    path_only,
                    parent.routes.get(self.path, (404, "text/plain", b"not found")),
                )
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args) -> None:  # noqa: A002
                pass

        self._srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._srv.serve_forever, daemon=True)
        self._thread.start()
        return self

    @property
    def base_url(self) -> str:
        assert self._srv is not None
        return f"http://127.0.0.1:{self._srv.server_address[1]}"

    def __exit__(self, *_exc) -> None:
        if self._srv is not None:
            self._srv.shutdown()
            self._srv.server_close()


# ── Wave 1: MT5 macOS TCC/CrossOver/non-C hash/single-file ticks & permissions ──


def test_mt5_macos_discovery_skips_tcc_supports_legacy_crossover_and_non_c_hash(tmp_path: Path, monkeypatch):
    home = tmp_path / "home"
    app_sup = home / "Library" / "Application Support"
    (app_sup / "AddressBook").mkdir(parents=True)
    (app_sup / "CallHistoryDB").mkdir(parents=True)
    # New official Wine container
    new_wine = app_sup / "net.metaquotes.wine.metatrader5"
    (new_wine / "drive_c" / "Program Files" / "MetaTrader 5").mkdir(parents=True)
    (new_wine / "drive_c" / "Program Files" / "MetaTrader 5" / "terminal64.exe").write_bytes(b"MZ")
    # Legacy official CrossOver container
    legacy = app_sup / "MetaTrader 5" / "Bottles" / "metatrader5"
    (legacy / "drive_c" / "Program Files" / "MetaTrader 5").mkdir(parents=True)
    (legacy / "drive_c" / "Program Files" / "MetaTrader 5" / "terminal64.exe").write_bytes(b"MZ")

    touched: list[str] = []
    orig_is_dir = Path.is_dir

    def guarded_is_dir(self: Path) -> bool:
        touched.append(self.name)
        if self.name in ("AddressBook", "CallHistoryDB"):
            raise PermissionError(f"TCC denied {self}")
        return orig_is_dir(self)

    monkeypatch.setattr(Path, "is_dir", guarded_is_dir)
    found = mt5_service_client._collect_macos_wine_containers(app_sup)
    names = {p.name for p in found}
    assert "net.metaquotes.wine.metatrader5" in names
    assert "metatrader5" in names
    assert "AddressBook" not in touched
    assert "CallHistoryDB" not in touched

    # Non-C Wine drive path normalization (/dosdevices/d:/...)
    norm = mt5_service_client.normalize_terminal_data_path(
        "/Users/alice/Library/Application Support/net.metaquotes.wine.metatrader5/dosdevices/d:/MT5/data"
    )
    assert norm == "d:/mt5/data"


def test_mt5_pass2_missing_wineprefix_fallback_and_sibling_isolation(tmp_path: Path):
    p1 = tmp_path / "wine_a"
    p2 = tmp_path / "wine_b"
    exe1 = p1 / "drive_c" / "Program Files" / "MetaTrader 5" / "terminal64.exe"
    exe2 = p2 / "drive_c" / "Program Files" / "MetaTrader 5" / "terminal64.exe"
    exe1.parent.mkdir(parents=True)
    exe2.parent.mkdir(parents=True)
    exe1.write_bytes(b"MZ")
    exe2.write_bytes(b"MZ")

    layout1 = mt5_service_client.TerminalLayout(
        terminal_path=str(exe1),
        label="MT5 A",
        exe_path=exe1,
        data_dir=p1 / "data1",
        common_files_dir=p1 / "common",
        wine_prefix=p1,
    )
    layout2 = mt5_service_client.TerminalLayout(
        terminal_path=str(exe2),
        label="MT5 B",
        exe_path=exe2,
        data_dir=p2 / "data2",
        common_files_dir=p2 / "common",
        wine_prefix=p2,
    )
    # Process with missing WINEPREFIX (e.g. macOS AccessDenied on env) matches layout1 via Pass 2 fallback
    snaps_no_env = mt5_service_client._snapshot_macos_mt5_processes(
        process_iter=lambda _attrs: [
            {"pid": 4242, "name": "terminal64.exe", "cmdline": ["C:\\Program Files\\MetaTrader 5\\terminal64.exe"], "environ": {}}
        ]
    )
    assert (
        mt5_service_client._match_layout_running_pid(
            layout1, str(exe1), snaps_no_env, allow_folder_fallback=True
        )
        == 4242
    )

    # Process whose WINEPREFIX explicitly belongs to sibling layout2 must NOT hijack layout1
    snaps_sibling = mt5_service_client._snapshot_macos_mt5_processes(
        process_iter=lambda _attrs: [
            {"pid": 5252, "name": "terminal64.exe", "cmdline": ["C:\\Program Files\\MetaTrader 5\\terminal64.exe"], "environ": {"WINEPREFIX": str(p2)}}
        ]
    )
    assert (
        mt5_service_client._match_layout_running_pid(
            layout1, str(exe1), snaps_sibling, allow_folder_fallback=True
        )
        is None
    )
    assert (
        mt5_service_client._match_layout_running_pid(
            layout2, str(exe2), snaps_sibling, allow_folder_fallback=True
        )
        == 5252
    )

    # Process running under an unknown custom Wine prefix sharing "MetaTrader 5" folder name
    # MUST NOT falsely match layout1 when WINEPREFIX is readable from proc.environ().
    custom_prefix = tmp_path / "custom_wine_unlisted"
    snaps_custom = mt5_service_client._snapshot_macos_mt5_processes(
        process_iter=lambda _attrs: [
            {"pid": 6363, "name": "terminal64.exe", "cmdline": ["C:\\Program Files\\MetaTrader 5\\terminal64.exe"], "environ": {"WINEPREFIX": str(custom_prefix)}}
        ]
    )
    assert (
        mt5_service_client._match_layout_running_pid(
            layout1, str(exe1), snaps_custom, allow_folder_fallback=True
        )
        is None
    )

    # Even when proc.environ() fails (AccessDenied / environ=None), a cmdline embedding another
    # prefix's /drive_c/ path MUST NOT falsely match layout1 via Pass 2 folder fallback.
    snaps_other_drive_c = mt5_service_client._snapshot_macos_mt5_processes(
        process_iter=lambda _attrs: [
            {
                "pid": 7474,
                "name": "terminal64.exe",
                "cmdline": [f"{custom_prefix}/drive_c/Program Files/MetaTrader 5/terminal64.exe"],
                "environ": None,
            }
        ]
    )
    assert (
        mt5_service_client._match_layout_running_pid(
            layout1, str(exe1), snaps_other_drive_c, allow_folder_fallback=True
        )
        is None
    )


def test_mt5_single_file_atomic_live_ticks_and_legacy_bin_fallback(tmp_path: Path):
    bridge_dir = tmp_path / "bridge"
    bridge_dir.mkdir()
    client = mt5_service_client._BridgeServiceClient()
    hb = mt5_service_client.HeartbeatSnapshot(
        bridge_dir=bridge_dir,
        terminal_hash="0123456789abcdef",
        protocol_version=1,
        timestamp_ms=1_700_000_005_000,
        age_ms=100,
        fresh=True,
        connected=True,
        data_path="c:/mt5",
        install_path="c:/mt5",
        company="Demo",
        name="MT5",
        build=4000,
        maxbars=100000,
        trade_allowed=True,
        server="Demo-Server",
        login=12345,
        currency="USD",
        leverage=100,
        account_company="Demo",
        trade_mode=0,
        server_time_sec=1_700_000_005,
        utc_offset_seconds=0,
        instance_id="inst-1",
    )

    # Single-file atomic live_ticks.json (no live_ticks.bin needed)
    atomic_payload = {
        "protocolVersion": 1,
        "sessionId": client._session_id,
        "instanceId": "inst-1",
        "server": "Demo-Server",
        "login": 12345,
        "seq": 7,
        "updatedAtMs": 1_700_000_005_000,
        "connected": True,
        "symbols": ["XAUUSD", "EURUSD"],
        "present": [True, True],
        "last": [2650.20, 1.0813],
        "volume": [1.0, 2.0],
        "timeMsc": [1_700_000_001_000, 1_700_000_002_000],
        "bid": [2650.10, 1.0812],
        "ask": [2650.30, 1.0814],
        "flags": [2, 6],
    }
    (bridge_dir / "live_ticks.json").write_text(json.dumps(atomic_payload), encoding="utf-8")
    ticks = client._try_read_live_ticks(bridge_dir, 7, ["XAUUSD", "EURUSD"], hb)
    assert ticks is not None
    assert ticks["connected"] is True
    assert ticks["ticks"]["XAUUSD"]["bid"] == pytest.approx(2650.10)
    assert ticks["ticks"]["EURUSD"]["ask"] == pytest.approx(1.0814)

    # Legacy dual-file fallback (live_ticks.json without inline arrays + TXB1 live_ticks.bin)
    legacy_meta = {
        "protocolVersion": 1,
        "sessionId": client._session_id,
        "instanceId": "inst-1",
        "server": "Demo-Server",
        "login": 12345,
        "seq": 9,
        "updatedAtMs": 1_700_000_009_000,
        "connected": True,
        "symbols": ["EURUSD"],
        "present": [True],
        "last": [1.0813],
        "volume": [1.0],
    }
    (bridge_dir / "live_ticks.json").write_text(json.dumps(legacy_meta), encoding="utf-8")
    hdr = mt5_service_client.TXB1_HEADER_STRUCT.pack(
        mt5_service_client.TXB1_MAGIC,
        mt5_service_client.TXB1_KIND_TICKS_QUOTE,
        0,
        1,
    )
    row_bin = struct.pack("<qddii", 1_700_000_009_000, 1.0812, 1.0814, 2, 0)
    (bridge_dir / "live_ticks.bin").write_bytes(hdr + row_bin)
    legacy_ticks = client._try_read_live_ticks(bridge_dir, 9, ["EURUSD"], hb)
    assert legacy_ticks is not None
    assert legacy_ticks["ticks"]["EURUSD"]["bid"] == pytest.approx(1.0812)


def test_panel_sources_isolation_os_metadata_permissions_and_secret_degrade(tmp_path: Path, monkeypatch):
    class _BrokenStatusSource(Source):
        id = "broken_local"
        status_detail_key = "localInfo"
        descriptor = {
            "name": "Broken Local",
            "sourceIds": ["broken_local"],
            "kinds": ["bars"],
            "assetClasses": ["fx"],
            "credentials": "none",
            "paid": False,
            "localGateway": True,
            "supports": ["history"],
        }

        async def describe(self, source_id: str) -> dict:
            return coverage([row({"markets": ["FX"]}, "bars", [("1d", "P30D", 100)])], concurrency=2, rpm=60)

        def status_detail(self, source_id: str) -> dict:
            raise PermissionError("simulated TCC denial")

    class _HealthySecretSource(Source):
        id = "secret_src"
        secret_settings = ("apiKey",)
        descriptor = {
            "name": "Secret Source",
            "sourceIds": ["secret_src"],
            "kinds": ["bars"],
            "assetClasses": ["equity"],
            "credentials": "required",
            "paid": True,
            "supports": ["history"],
            "settings": [{"name": "apiKey", "label": "API Key", "kind": "string", "secret": True}],
        }

        async def describe(self, source_id: str) -> dict:
            return coverage([row({"markets": ["US"]}, "bars", [("1d", "P30D", 100)])], concurrency=2, rpm=60)

        async def load_secrets(self, source_id: str) -> None:
            raise ContractError("secret_store_failed", "macOS Keychain locked")

    async def scenario():
        m = Market(None, tmp_path / "m_iso", sources=[])
        m.registry.add(_BrokenStatusSource(m))
        m.registry.add(_HealthySecretSource(m))
        try:
            # Market.start() gracefully degrades on secret_store_failed instead of crashing process
            await m.start(load_catalogs=False)
            assert m.registry.entry("secret_src").problem is not None
            assert m.registry.entry("secret_src").problem["code"] == "source_unavailable"
            assert "Keychain locked" in m.registry.entry("secret_src").problem["message"]

            # Panel._sources() isolates broken_local status_detail failure and still returns secret_src
            res = await m.panel._sources({}, None)
            by_id = {r["source"]["sourceId"]: r for r in res["sources"]}
            assert "broken_local" in by_id and "secret_src" in by_id
            assert by_id["broken_local"]["problem"] is not None

            # OS metadata filtering in folder_files
            from modules.market.backend.imports import folder_files

            imp_dir = tmp_path / "imp"
            imp_dir.mkdir()
            (imp_dir / "._AAPL.csv").write_bytes(b"\x00\x05\x16\x07AppleDouble")
            (imp_dir / ".DS_Store").write_bytes(b"Bud1")
            (imp_dir / "AAPL.csv").write_text("time,open,high,low,close,volume\n2026-01-02,100,101,99,100.5,1000\n", encoding="utf-8")
            files = folder_files(imp_dir)
            assert [Path(p).name for p in files] == ["AAPL.csv"]

            # Post-256KB invalid UTF-8 byte caught cleanly into per-file problem without crashing AAPL.csv
            bad_csv = imp_dir / "BAD_UTF8.csv"
            header = "time,open,high,low,close,volume\n"
            good_line = "2026-01-02,100,101,99,100.5,1000\n"
            body = (header + good_line * 10_000).encode("utf-8") + b"\xff\xfe\xfd\n"
            bad_csv.write_bytes(body)
            imported = await m.write_data.import_files(
                folder_files(imp_dir), {"name": "bad-test", "market": "US", "timeframe": "1d"}, None
            )
            stored_imp = m.write_data.imports.read(imported["importId"])
            assert stored_imp is not None
            bad_entry = next(f for f in stored_imp["files"] if f["file"] == "BAD_UTF8.csv")
            assert bad_entry["problem"] is not None
            assert imported["rows"] >= 1
        finally:
            await m.close()

    asyncio.run(scenario())


# ── Wave 2: Contracts, Q-2 permission redline, batch isolation, watchlists & selection ──


def test_wave2_contracts_screener_q2_redline_batch_isolation_watchlist_and_selection(tmp_path: Path):
    # Contract validation: Download with canRetry + failures, ScreenCondition aliases, ScreenScopeInput symbols, discriminator
    dl = Download.model_validate({
        "jobId": "job-1",
        "state": "failed",
        "createdAt": "2026-12-30T00:00:00Z",
        "request": {"targets": [{"symbol": "AAPL"}], "targetCount": 1, "kinds": [{"kind": "bars", "timeframe": "1d"}]},
        "done": 1,
        "total": 2,
        "failed": 1,
        "rows": 10,
        "bytes": 1024,
        "waitingFor": None,
        "waitingUntil": None,
        "interruption": None,
        "canRetry": True,
        "failures": [{
            "target": "AAPL",
            "instrumentId": "vi2_aapl",
            "kind": "bars",
            "problem": {"code": "source_unavailable", "message": "down", "sourceId": "yahoo", "status": 503, "retryAt": None},
        }],
    })
    assert dl.canRetry is True and len(dl.failures) == 1

    cond = ScreenCondition.model_validate({"field": "close", "op": "gte", "rhs": 100, "id": "legacy-cond-1", "unit": "%"})
    assert cond.op == ">="
    assert not hasattr(cond, "unit")
    scope_sym = ScreenScopeInput.model_validate({"kind": "symbols", "symbols": ["AAPL"]})
    assert scope_sym.kind == "symbols"
    rs = RunScreen.model_validate({"mode": "conditions", "scope": {"kind": "symbols", "symbols": ["AAPL"]}, "conditions": [{"field": "close", "op": "gt", "rhs": 10}]})
    assert rs.conditions and rs.conditions[0].op == ">"
    assert Downloads.model_validate({"operation": {"op": "list"}}).operation.op == "list"
    assert WriteWatchlist.model_validate({"operation": {"op": "delete", "watchlistId": "wl-1"}}).operation.op == "delete"
    assert WriteScreen.model_validate({"operation": {"op": "delete", "screenId": "sc-1"}}).operation.op == "delete"
    qi = QuoteItem.model_validate({"symbol": "BROKEN", "instrumentId": None, "quote": None, "problem": {"code": "source_unavailable", "message": "err"}})
    assert qi.instrumentId is None
    mt = Match.model_validate({
        "status": "unavailable",
        "symbol": "BROKEN",
        "problem": {"code": "source_unavailable", "message": "err", "sourceId": "yahoo", "status": 503, "retryAt": None},
    })
    assert mt.status == "unavailable"

    async def scenario():
        class _GoodQuoteSource(Source):
            id = "good_q"
            descriptor = {
                "name": "Good Quote",
                "sourceIds": ["good_q"],
                "kinds": ["quotes", "bars"],
                "assetClasses": ["equity", "fx", "precious_metal"],
                "credentials": "none",
                "paid": False,
                "supports": ["history", "live"],
            }

            async def describe(self, source_id: str) -> dict:
                return coverage([
                    row({"markets": ["US"]}, "quotes", live="realtime"),
                    row({"markets": ["FX"], "assetClasses": ["fx"]}, "bars", [("1d", "P30D", 100), ("1m", "P7D", 100)], live="realtime"),
                    row({"markets": ["FX"], "assetClasses": ["fx"]}, "quotes", live="realtime"),
                    row({"markets": ["FX"], "assetClasses": ["precious_metal"]}, "bars", [("1d", "P30D", 100), ("1m", "P7D", 100)], live="realtime"),
                    row({"markets": ["FX"], "assetClasses": ["precious_metal"]}, "quotes", live="realtime"),
                ], concurrency=4, rpm=120)

            async def quotes(self, source_id: str, targets: list[Target], basis: str) -> dict[str, dict]:
                ts = str(now_ns())
                return {
                    t.instrument["instrumentId"]: {
                        "quote": {
                            "price": "200.5",
                            "last": "200.5",
                            "change": None,
                            "changePercent": None,
                            "asOf": ts,
                            "fieldAsOf": {"price": ts},
                            "delayed": False,
                        }
                    }
                    for t in targets
                }

        m = Market(None, tmp_path / "m_w2", sources=[])
        m.registry.add(_GoodQuoteSource(m))
        await m.start(load_catalogs=False)
        try:
            iid_aapl = m.identity.upsert_listings("US", [{"code": "AAPL", "name": "Apple", "currency": "USD"}], source="good_q")[0]
            m.identity.upsert_listings("US", [{"code": "MSFT", "name": "Microsoft", "currency": "USD"}], source="good_q")
            m.identity.catalog_state("US", "listings", "ready")

            # Seed 1d bars for AAPL only; leave MSFT missing history to test fill="none"
            t0 = int(datetime(2026, 12, 1, tzinfo=UTC).timestamp()) * NS
            m.store.write(
                SeriesKey(iid_aapl, "ohlcv", "last", "regular", "1d"),
                {
                    "time": np.asarray([t0, t0 + DAY_NS], dtype=np.int64),
                    "close_time": np.asarray([t0 + DAY_NS, t0 + 2 * DAY_NS], dtype=np.int64),
                    "open": np.asarray([100.0, 102.0]),
                    "high": np.asarray([103.0, 105.0]),
                    "low": np.asarray([99.0, 101.0]),
                    "close": np.asarray([102.0, 104.0]),
                    "volume": np.asarray([1000.0, 1200.0]),
                },
                fetched=[(t0, t0 + 2 * DAY_NS)],
                source="good_q",
            )
            m.merged.ensure_synced()

            # Q-2: Saved script with omitted mode MUST raise invalid_input (never bypass ["read", "code"])
            saved_script = m.screens.save("ws1", None, None, {
                "name": "My Script",
                "mode": "script",
                "scope": {"kind": "symbols", "symbols": ["AAPL"]},
                "script": "def screen(ctx):\n    return ctx.close > 0\n",
            })
            with pytest.raises(ContractError) as exc_script:
                await m.screener.run({"screenId": saved_script["id"], "fill": "none"}, workspace_id="ws1")
            assert exc_script.value.code == "invalid_input"

            # Saved conditions: omitted mode auto-runs; mismatched explicit mode fails invalid_input
            saved_cond = m.screens.save("ws1", None, None, {
                "name": "My Conds",
                "mode": "conditions",
                "scope": {"kind": "symbols", "symbols": ["AAPL", "MSFT"]},
                "conditions": [{"field": "close", "op": ">", "rhs": 50}],
            })
            with pytest.raises(ContractError) as exc_mismatch:
                await m.screener.run({"screenId": saved_cond["id"], "mode": "formula", "fill": "none"}, workspace_id="ws1")
            assert exc_mismatch.value.code == "invalid_input"

            res_cond = await m.screener.run({"screenId": saved_cond["id"], "fill": "none"}, workspace_id="ws1")
            assert res_cond["total"] >= 1

            # History screen with fill="none" returns lightweight local missingHistory without remote jobs
            saved_hist = m.screens.save("ws1", None, None, {
                "name": "My Hist",
                "mode": "formula",
                "scope": {"kind": "symbols", "symbols": ["AAPL", "MSFT"]},
                "formula": "sma(close, 5) > 50",
            })
            res_hist = await m.screener.run({"screenId": saved_hist["id"], "fill": "none"}, workspace_id="ws1")
            assert res_hist["missingHistory"] is not None
            assert res_hist["missingHistory"]["needed"] >= 1
            assert res_hist["missingHistory"]["total"] == 2

            # Q-4: Batch quotes & instruments.get isolate single failing symbol
            orig_resolve = m.instruments.resolve

            async def flaky_resolve(req: dict):
                if "BROKEN" in str(req.get("text") or ""):
                    raise MarketError("source_unavailable", "broker down", source_id="mt5")
                return await orig_resolve(req)

            m.instruments.resolve = flaky_resolve  # type: ignore[method-assign]
            q_out = await m.public.quotes({"symbols": ["US:AAPL", "BROKEN"]})
            by_sym = {item["symbol"]: item for item in q_out["items"]}
            assert by_sym["AAPL"]["quote"]["price"] == "200.5"
            assert by_sym["BROKEN"]["instrumentId"] is None
            assert by_sym["BROKEN"]["problem"]["code"] == "source_unavailable"

            g_out = await m.public.get({"symbols": ["US:AAPL", "BROKEN"]})
            by_match = {item["symbol"]: item for item in g_out["items"]}
            assert by_match["AAPL"]["status"] == "found"
            assert by_match["BROKEN"]["status"] == "unavailable"
            assert by_match["BROKEN"]["problem"]["code"] == "source_unavailable"

            # Watchlist add with omitted section appends to the last section (sections[-1]).
            wl = await m.watchlists.write_action({
                "operation": {
                    "op": "create",
                    "name": "W1",
                    "sections": [{"name": "First", "symbols": []}, {"name": "Last", "symbols": []}],
                }
            })
            wl_id = wl["watchlist"]["id"]
            await m.watchlists.write_action({
                "operation": {"op": "update", "watchlistId": wl_id, "revision": 1, "add": [{"symbol": "US:AAPL"}]}
            })
            sec_map = {s["name"]: s["members"] for s in m.watchlists.get(wl_id)["sections"]}
            assert len(sec_map["First"]) == 0 and len(sec_map["Last"]) == 1

            # Q-9: admin.selection respects market="FX" and includes FX (precious_metal)
            sel_fx = m.admin.selection(market="FX")
            markets_seen = {r["market"] for r in sel_fx}
            assert "FX (fx)" in markets_seen
            assert "FX (precious_metal)" in markets_seen
            assert not any(mkt in ("US", "CN", "HK", "TW") for mkt in markets_seen)
        finally:
            await m.close()

    asyncio.run(scenario())


# ── Wave 3: Dukascopy, provisionalSpans 4-place closure, unified previous_close, data_format(11) ──


def test_wave3_dukascopy_provisional_spans_previous_close_and_v11_migration(tmp_path: Path):
    # 1. combine_bid_ask_candles drops maintenance/holiday zero-volume flat filler bars, keeps active bars
    t_maint = int(datetime(2026, 12, 25, 10, 0, tzinfo=UTC).timestamp()) * NS
    t_active = int(datetime(2026, 12, 29, 10, 0, tzinfo=UTC).timestamp()) * NS
    t_active_zero_v_move = int(datetime(2026, 12, 29, 10, 1, tzinfo=UTC).timestamp()) * NS
    bid = {
        t_maint: (2600.0, 2600.0, 2600.0, 2600.0, 0.0),
        t_active: (2610.0, 2612.0, 2609.0, 2611.0, 5.0),
        t_active_zero_v_move: (2612.0, 2613.0, 2611.0, 2612.5, 0.0),
    }
    ask = {
        ts: (o + 0.2, h + 0.2, lo + 0.2, c + 0.2, v)
        for ts, (o, h, lo, c, v) in bid.items()
    }
    combined = combine_bid_ask_candles(bid, ask, 60 * NS)
    assert combined["time"].tolist() == [t_active, t_active_zero_v_move]

    # 2. _synthesize_daily_from_1m keeps failed day (HTTP 503 on Dec 18) as explicit unavailable span
    async def check_duka_synth_and_provisional():
        m = Market(None, tmp_path / "m_w3", sources=[])
        duka = DukascopySource(m)
        m.registry.add(duka)
        await m.start(load_catalogs=False)
        try:
            xau_id = m.identity.find_code("FX", "XAUUSD")
            assert xau_id is not None
            xau_rec = m.identity.record(xau_id)
            assert xau_rec is not None

            # R2-M1: Dec 17 (Thu) UTC day HTTP 503 spans both Thu Dec 17 (00:00Z..22:00Z)
            # and the opening 2h of Fri Dec 18 (22:00Z..24:00Z). BOTH FX trading days must be
            # omitted from synthesized daily bars and explicitly marked unavailable.
            dec16_open = int(datetime(2026, 12, 15, 22, 0, tzinfo=UTC).timestamp()) * NS
            dec17_open = int(datetime(2026, 12, 16, 22, 0, tzinfo=UTC).timestamp()) * NS
            dec18_open = int(datetime(2026, 12, 17, 22, 0, tzinfo=UTC).timestamp()) * NS
            dec18_close = int(datetime(2026, 12, 18, 22, 0, tzinfo=UTC).timestamp()) * NS

            async def fake_day_1m(_code: str, _scale: float, day_d, *, use_http: bool = True):
                if day_d.isoformat() == "2026-12-17":
                    raise MarketError("source_unavailable", "HTTP 503", source_id="dukascopy", status=503)
                bar_t = int(datetime(day_d.year, day_d.month, day_d.day, 12, 0, tzinfo=UTC).timestamp()) * NS
                return {
                    "time": np.asarray([bar_t], dtype=np.int64),
                    "close_time": np.asarray([bar_t + 60 * NS], dtype=np.int64),
                    "open": np.asarray([2600.0]),
                    "high": np.asarray([2610.0]),
                    "low": np.asarray([2595.0]),
                    "close": np.asarray([2605.0]),
                    "volume": np.asarray([10.0]),
                }

            duka._day_1m = fake_day_1m  # type: ignore[method-assign]
            daily_synth, _synth_start, _trunc, unavail = await duka._synthesize_daily_from_1m(
                "XAUUSD", 1000.0, dec16_open, dec18_close
            )
            emitted_opens = set(daily_synth["time"].tolist())
            assert dec16_open in emitted_opens
            assert dec17_open not in emitted_opens
            assert dec18_open not in emitted_opens  # never emit truncated Dec 18 missing its first 2h
            assert any(a <= dec17_open < b for a, b, _r, _p in unavail)
            assert any(a <= dec18_open < b for a, b, _r, _p in unavail)

            # 3. provisionalSpans 4-place state machine closure
            key_1m = SeriesKey(xau_id, "ohlcv", "last", "continuous", "1m")
            t_start = int(datetime(2026, 12, 30, 0, 0, tzinfo=UTC).timestamp()) * NS
            t_end = t_start + 5 * 60 * NS
            # Seed unavailable first, then write provisional_spans -> must clear unavailable!
            m.store.write(
                key_1m,
                None,
                unavailable=[(t_start, t_end, t_end + 3600 * NS, {"code": "no_data", "message": "not yet"})],
                source="dukascopy",
            )
            cols_5 = {
                "time": np.asarray([t_start + i * 60 * NS for i in range(5)], dtype=np.int64),
                "close_time": np.asarray([t_start + (i + 1) * 60 * NS for i in range(5)], dtype=np.int64),
                "open": np.full(5, 2650.0),
                "high": np.full(5, 2652.0),
                "low": np.full(5, 2649.0),
                "close": np.full(5, 2651.0),
                "volume": np.full(5, 1.0),
            }
            ptr = m.store.write(key_1m, cols_5, provisional_spans=[(t_start, t_end)], source="dukascopy")
            assert ptr.get("provisionalSpans") == [[t_start, t_end, "have"]]
            assert ptr.get("unavailable") == []

            # R2-I4: library.series_rows() counts provisionalSpans as covered -> gaps == 0.
            lib_rows = library.series_rows(m, {"timeframe": "1m"})
            xau_lib = next(r for r in lib_rows if r["instrumentId"] == xau_id and r["timeframe"] == "1m")
            assert xau_lib["gaps"] == 0

            # Before settle cutoff: Planner.missing() holds provisionalSpans -> zero re-fetch gap!
            model = MarketInstrument.from_wire(xau_rec)
            plan_1m = m.data.plan(xau_rec, ohlcv_series(model, "1m", session_scope="continuous", adjustment="raw"), t_start)
            before_settle = int(datetime(2026, 12, 30, 12, 0, tzinfo=UTC).timestamp()) * NS
            assert Planner(m).provisional_settle_cutoff(plan_1m, before_settle) <= t_start
            assert Planner(m).missing(plan_1m, t_start, t_end, now=before_settle) == []

            # After settle cutoff (next day 03:00 UTC > 02:00 UTC): Planner releases provisionalSpans for authoritative overwrite
            after_settle = int(datetime(2026, 12, 31, 4, 0, tzinfo=UTC).timestamp()) * NS
            assert Planner(m).missing(plan_1m, t_start, t_end, now=after_settle) == [(t_start, t_end)]

            # data_render recognizes 1m provisionalSpans for 5m aggregation
            cov = m.data.renderer._covered_spans_for_local_rows(plan_1m, ptr, None, subminute=False)
            assert cov == [[t_start, t_end, "have"]]

            # Authoritative write trims provisionalSpans
            ptr2 = m.store.write(key_1m, cols_5, fetched=[(t_start, t_end)], source="dukascopy")
            assert "provisionalSpans" not in ptr2

            # 4. Unified previous_close: immediately preceding session check, stale bar rejection,
            #    per-Market O(1) cache + store-version invalidation, weekend asOf consistency, and 14d cold fetch.
            assert reference_close._COLD_FETCH_DAYS == 14
            key_1d = SeriesKey(xau_id, "ohlcv", "last", "continuous", "1d")
            # Seed a 3-week-old stale daily bar -> previous_close MUST return None (never treat stale bar as yesterday).
            stale_o, stale_c = calendars.bar_grid(
                "FX_24_5",
                "1d",
                int(datetime(2026, 12, 1, 0, 0, tzinfo=UTC).timestamp()) * NS,
                int(datetime(2026, 12, 5, 0, 0, tzinfo=UTC).timestamp()) * NS,
                "continuous",
            )
            m.store.write(
                key_1d,
                {
                    "time": stale_o[:1],
                    "close_time": stale_c[:1],
                    "open": np.asarray([2500.0]),
                    "high": np.asarray([2510.0]),
                    "low": np.asarray([2495.0]),
                    "close": np.asarray([2505.0]),
                    "volume": np.asarray([50.0]),
                },
                fetched=[(int(stale_o[0]), int(stale_c[0]))],
                source="dukascopy",
            )
            as_of_dec30 = int(datetime(2026, 12, 30, 12, 0, tzinfo=UTC).timestamp()) * NS
            assert reference_close.previous_close(m.store, m.actions, xau_rec, as_of_dec30) is None

            # Now write Dec 28 & Dec 29 sessions -> Dec 30 intraday returns Dec 29 close (NOT Dec 28!)
            d_opens, d_closes = calendars.bar_grid(
                "FX_24_5",
                "1d",
                int(datetime(2026, 12, 26, 0, 0, tzinfo=UTC).timestamp()) * NS,
                int(datetime(2026, 12, 31, 0, 0, tzinfo=UTC).timestamp()) * NS,
                "continuous",
            )
            dec30_open = reference_close.current_session_open_ns("FX_24_5", as_of_dec30)
            prior_mask = d_opens < dec30_open
            d_o = d_opens[prior_mask][-2:]
            d_c = d_closes[prior_mask][-2:]
            assert len(d_o) == 2
            m.store.write(
                key_1d,
                {
                    "time": d_o,
                    "close_time": d_c,
                    "open": np.asarray([2600.0, 2620.0]),
                    "high": np.asarray([2625.0, 2645.0]),
                    "low": np.asarray([2595.0, 2615.0]),
                    "close": np.asarray([2620.0, 2640.0]),
                    "volume": np.asarray([100.0, 120.0]),
                },
                fetched=[(int(d_o[0]), int(d_c[-1]))],
                source="dukascopy",
            )
            prev_res = reference_close.previous_close_cached(m, xau_rec, as_of_dec30)
            assert prev_res is not None
            assert prev_res[0] == pytest.approx(2640.0)
            # Subsequent live ticks hit the per-Market O(1) cache cleanly without touching SeriesStore.
            hit, cached_val = reference_close.lookup_cached_previous_close(m, xau_rec, as_of_dec30 + 5 * NS)
            assert hit is True and cached_val == prev_res
            enriched = reference_close.enrich_quote_with_previous_close(
                {"price": "2666.40", "last": "2666.40", "asOf": str(as_of_dec30), "delayed": False},
                xau_rec,
                prev_res[0],
            )
            assert enriched["changeBasis"] == "previous_session_close"
            assert float(enriched["change"]) == pytest.approx(26.40, abs=1e-4)
            assert float(enriched["changePercent"]) == pytest.approx(1.0, abs=1e-4)

            # Weekend Global Overview: quote's Friday asOf uses Thursday's close (NOT Friday's close / 0.00%).
            fri_opens, fri_closes = calendars.bar_grid(
                "FX_24_5",
                "1d",
                int(datetime(2026, 12, 16, 0, 0, tzinfo=UTC).timestamp()) * NS,
                int(datetime(2026, 12, 19, 0, 0, tzinfo=UTC).timestamp()) * NS,
                "continuous",
            )
            # fri_opens[-2] = Thu Dec 17 session, fri_opens[-1] = Fri Dec 18 session
            m.store.write(
                key_1d,
                {
                    "time": fri_opens[-2:],
                    "close_time": fri_closes[-2:],
                    "open": np.asarray([2600.0, 2620.0]),
                    "high": np.asarray([2625.0, 2655.0]),
                    "low": np.asarray([2595.0, 2615.0]),
                    "close": np.asarray([2620.0, 2646.2]),
                    "volume": np.asarray([100.0, 120.0]),
                },
                fetched=[(int(fri_opens[-2]), int(fri_closes[-1]))],
                source="dukascopy",
            )
            fri_quote_as_of = int(datetime(2026, 12, 18, 21, 55, tzinfo=UTC).timestamp()) * NS
            m.board._precious_quotes["XAUUSD"] = {"last": 2646.2, "asOf": fri_quote_as_of}
            ov_base: dict = {"last": None, "prev": None, "pct": None, "spark": [], "intradaySpark": []}
            m.board._global._overlay_global_precious(ov_base, "XAUUSD", xau_rec)
            assert ov_base["prev"] == pytest.approx(2620.0)
            assert ov_base["pct"] == pytest.approx(1.0)

            # 4b. Dukascopy same-day 1m history MUST NOT download 22 hours of {HH}h_ticks.bi5.
            tick_calls: list[int] = []

            async def forbid_day_ticks(*_a, **_kw):
                tick_calls.append(1)
                raise AssertionError("1m history must never synthesize from hourly {HH}h_ticks.bi5")

            async def none_day_1m(*_a, **_kw):
                return None

            duka._day_ticks = forbid_day_ticks  # type: ignore[method-assign]
            duka._day_1m = none_day_1m  # type: ignore[method-assign]
            today_now = now_ns()
            today_start = (today_now // DAY_NS) * DAY_NS
            # Pick a weekday window (or current UTC day) so if today is a trading day, unavailable span is returned cleanly.
            res_today_1m = await duka.history(
                "dukascopy",
                Target(xau_rec, []),
                "bars",
                "1m",
                "last",
                today_start,
                max(today_start + 3600 * NS, today_now),
            )
            assert tick_calls == []
            assert len(res_today_1m.columns.get("time", ())) == 0

            # 5. admin._checks skips synthesizedFrom (1s) on Dukascopy; TimeoutError recorded;
            #    transient live/quote failure -> "failing" -> probe() succeeds -> "working" (no channel lock-in!).
            probed_tfs: list[str] = []

            async def fake_duka_history(_sid, _target, _kind, tf, _basis, _start, _end):
                probed_tfs.append(tf)
                raise TimeoutError("simulated timeout")

            duka.history = fake_duka_history  # type: ignore[method-assign]
            probe_res = await m.admin._checks("dukascopy", None)
            assert probed_tfs and all(tf != "1s" for tf in probed_tfs)
            assert probe_res["unreachable"] == "timeout"
            assert m.registry.entry("dukascopy").failed is not None
            assert m.admin.row("dukascopy")["state"] == "failing"

            # Simulate a live failure -> "failing" -> probe() succeeds -> restored to "working"!
            m.registry.unreached(
                "dukascopy",
                MarketError("source_unavailable", "live websocket dropped", source_id="dukascopy"),
            )
            assert m.admin.row("dukascopy")["state"] == "failing"

            async def ok_duka_history(_sid, _target, _kind, _tf, _basis, _start, _end):
                return SimpleNamespace(columns=bars.empty(), next=None)

            duka.history = ok_duka_history  # type: ignore[method-assign]
            probe_ok = await m.admin.probe("dukascopy")
            assert probe_ok["unreachable"] is None
            assert probe_ok["passed"] == 1
            assert m.registry.entry("dukascopy").failed is None
            assert m.admin.row("dukascopy")["state"] == "working"

            # 6. data_format stays at 10 (0.4.12 never ships blanket Dukascopy delete!)
            assert market_module.format_version == 10
            assert 11 not in market_module.format_steps
            assert m.store.pointer(key_1m) is not None
            assert m.store.pointer(key_1d) is not None
        finally:
            await m.close()

    asyncio.run(check_duka_synth_and_provisional())


# ── Wave 4: Board honesty, US fallback/earnings, NasdaqTrader fallback/retry, Tencent delayed, Crypto oiCoin ──


def test_wave4_cn_hk_board_honesty_us_fallback_earnings_and_tencent_delayed(tmp_path: Path):
    # Q-19: Tencent delayed flag
    tc_sample = (
        'v_sh600519="1~贵州茅台~600519~1600.00~1580.00~1590.00~10000~0~0~1599.9~1~0~0~0~0~0~0~0~0~1600.1~1~0~0~0~0~0~0~0~0~0~20261230150000~20.00~1.27~1605.00~1585.00~1600.00/10000/1600000000~10000~160000~0~0";\n'
        'v_hk00700="100~腾讯控股~00700~420.00~415.00~418.00~5000000~0~0~419.8~1~0~0~0~0~0~0~0~0~420.2~1~0~0~0~0~0~0~0~0~0~2026/12/30 16:00:00~5.00~1.20~422.00~416.00~420.00/5000000/2100000000~5000000~2100000000~0~0";\n'
        'v_usAAPL="200~苹果~AAPL.OQ~250.00~248.00~249.00~30000000~0~0~249.9~1~0~0~0~0~0~0~0~0~250.1~1~0~0~0~0~0~0~0~0~0~2026-12-30 16:00:00~2.00~0.81~251.00~248.50~250.00/30000000/7500000000~30000000~7500000000~0~0";\n'
    )
    parsed_tc = parse_tencent_quotes(tc_sample)
    assert parsed_tc["sh600519"]["quote"]["delayed"] is False
    assert parsed_tc["hk00700"]["quote"]["delayed"] is True
    assert parsed_tc["usAAPL"]["quote"]["delayed"] is True

    # Q-16 & Q-17: CN/HK honesty (<90% -> sample, never pollute _cn_all_snapshot/_hk_all_snapshot; >=90% -> full)
    # + US Yahoo spark fallback enriched via Tencent US turnover + earningsState="error"
    cn_10 = [f"{600000 + i}.SH" for i in range(10)]
    tc_cn_partial = "".join(
        f'v_sh{600000 + i}="1~股{i}~{600000 + i}~10.00~9.90~9.95~1000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261230150000~0.10~1.01~10.10~9.90~10.00/1000/1000000~1000~100~0~0";\n'
        for i in range(5)  # 5 / 10 = 50% < 90%
    ).encode("gb18030")
    tc_cn_full = "".join(
        f'v_sh{600000 + i}="1~股{i}~{600000 + i}~10.00~9.90~9.95~1000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261230150000~0.10~1.01~10.10~9.90~10.00/1000/1000000~1000~100~0~0";\n'
        for i in range(9)  # 9 / 10 = 90% >= 90%
    ).encode("gb18030")
    tc_us_body = tc_sample.encode("gb18030")
    yahoo_spark_us = json.dumps({
        "spark": {
            "result": [
                {
                    "symbol": "AAPL",
                    "response": [{
                        "meta": {"symbol": "AAPL", "chartPreviousClose": 248.0, "regularMarketPrice": 250.0},
                        "timestamp": [1767100000],
                        "indicators": {"quote": [{"close": [250.0]}]},
                    }],
                },
                {
                    "symbol": "MSFT",
                    "response": [{
                        "meta": {"symbol": "MSFT", "chartPreviousClose": 420.0, "regularMarketPrice": 425.0},
                        "timestamp": [1767100000],
                        "indicators": {"quote": [{"close": [425.0]}]},
                    }],
                },
            ]
        }
    }).encode("utf-8")

    async def scenario():
        m = Market(None, tmp_path / "m_w4")
        try:
            m.identity.upsert_listings("CN", [{"code": c, "name": c, "assetClass": "equity"} for c in cn_10], source="test")
            with _LocalHttpServer({
                "/em_fail": (403, "text/plain", b"blocked"),
                "/tc_cn_partial": (200, "text/plain", tc_cn_partial),
                "/tc_cn_full": (200, "text/plain", tc_cn_full),
                "/nasdaq_fail": (403, "text/plain", b"akamai blocked"),
                "/yahoo_spark": (200, "application/json", yahoo_spark_us),
                "/tc_us": (200, "text/plain", tc_us_body),
                "/tc_us_empty": (200, "text/plain", b""),
            }) as srv:
                m.board.cn_stock_clist_url = f"{srv.base_url}/em_fail"
                m.board.tencent_quote_url = f"{srv.base_url}/tc_cn_partial?q="
                await m.board.refresh_cn_all_if_stale(wait=True, force=True)
                assert m.board._cn_all_snapshot == []  # small sample NEVER written into _cn_all_snapshot!
                # Screener reads _cn_all_sample_snapshot instead of falling back to empty/70-stock CSI 300!
                sc_rows, sc_venue, _ = await m.board._screener_live._fetch_scope_rows(
                    {"kind": "market", "market": "CN"}, None, force=False
                )
                assert sc_venue == "CN" and len(sc_rows) == 5
                ov_sample = await m.board.overview({"market": "a-shares"}, None)
                assert ov_sample["breadth"]["scope"] == "sample"
                assert ov_sample["breadth"]["sampleSize"] == 5
                assert ov_sample["breadth"]["degradedReason"]
                assert "cn_all" in ov_sample["errors"]

                # Now 9/10 (>= 90%) -> scope == "full", and full catalog NEVER pollutes _cn_csi300_snapshot!
                m.board._cn_csi300_snapshot = []
                m.board.tencent_quote_url = f"{srv.base_url}/tc_cn_full?q="
                await m.board.refresh_cn_all_if_stale(wait=True, force=True)
                assert len(m.board._cn_all_snapshot) == 9
                assert len(m.board._cn_csi300_snapshot) == 0  # synthetic 600000..600008 are not CSI300 core codes
                ov_full = await m.board.overview({"market": "a-shares"}, None)
                assert ov_full["breadth"]["scope"] == "full"

                # US fallback: Nasdaq 403 -> Yahoo spark + Tencent US turnover enrichment
                m.board.us_nasdaq_screener_url = f"{srv.base_url}/nasdaq_fail"
                m.board.yahoo_spark_url = f"{srv.base_url}/yahoo_spark"
                m.board.tencent_quote_url = f"{srv.base_url}/tc_us?q="
                m.intel.nasdaq_earnings_url = f"{srv.base_url}/nasdaq_fail"
                await m.board.refresh_us_top_if_stale(wait=True, force=True, timeout=15.0)
                aapl_row = next(r for r in m.board._us_all_snapshot if r["code"] == "AAPL")
                assert aapl_row["turnover"] == pytest.approx(7_500_000_000.0)
                await m.intel.refresh_calendar_if_stale(wait=True, force=True)
                us_ov = await m.board.overview({"market": "us"}, None)
                assert us_ov["earningsState"] == "error"
                assert "nasdaq_earnings" in us_ov["errors"]
                assert us_ov["turnoverAvailable"] is True

                # When Tencent also empty -> turnoverAvailable == False & movers.active == []
                m.board._us_all_snapshot = []
                m.board._us_top_snapshot = []
                m.board._live_spark.clear()
                m.board.tencent_quote_url = f"{srv.base_url}/tc_us_empty?q="
                await m.board.refresh_us_top_if_stale(wait=True, force=True, timeout=15.0)
                us_ov_no_to = await m.board.overview({"market": "us"}, None)
                assert us_ov_no_to["turnoverAvailable"] is False
                assert us_ov_no_to["movers"]["active"] == []

                # Friday night earnings window spans across weekend into next week's trading days
                fri_night_ns = int(datetime(2026, 12, 11, 23, 0, tzinfo=UTC).timestamp()) * NS
                end_ns = m.board._overview._us_earnings_window_end_ns(fri_night_ns)
                assert end_ns > fri_night_ns + 4 * DAY_NS
        finally:
            await m.close()

    asyncio.run(scenario())


def test_wave4_nasdaqtrader_bom_fallback_channels_and_retry(tmp_path: Path, monkeypatch):
    # UTF-8 BOM stripped cleanly
    assert _clean_directory_text(b"\xef\xbb\xbfSymbol|Security Name|\n").startswith("Symbol|Security Name|")

    # SEC JSON parser
    sec_payload = {
        "fields": ["cik", "name", "ticker", "exchange"],
        "data": [[320193, "Apple Inc.", "AAPL", "Nasdaq"], [789019, "Microsoft Corp", "MSFT", "Nasdaq"]],
    }
    parsed_sec = _parse_sec_exchange_tickers(sec_payload)
    assert [c["code"] for c in parsed_sec] == ["AAPL", "MSFT"]
    assert parsed_sec[0]["mic"] == "XNAS"

    async def scenario():
        m = Market(None, tmp_path / "m_listings", sources=[])
        src = NasdaqListings(m)
        m.registry.add(src)
        await m.start(load_catalogs=False)
        try:
            # 1. HTTPS succeeds with UTF-8 BOM stripped (no plaintext HTTP or anonymous FTP fallback exists)
            assert not hasattr(src, "_ftp_bytes")
            seen_urls: list[str] = []

            async def fake_bytes_https(_sid, url, **_kw):
                seen_urls.append(url)
                assert url.startswith("https://")
                if "nasdaqlisted.txt" in url:
                    return b"\xef\xbb\xbfSymbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares\nAAPL|Apple Inc. - Common Stock|Q|N|N|100|N|N\n"
                return b"\xef\xbb\xbfACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol\nIBM|IBM Corp|N|IBM|N|100|N|IBM\n"

            monkeypatch.setattr(src.egress, "bytes", fake_bytes_https)
            cands, _ = await src.catalog("nasdaqtrader", {"markets": ["US"]}, "production", None)
            assert {c["code"] for c in cands} == {"AAPL", "IBM"}
            assert src.last_catalog_degraded is False
            assert all(u.startswith("https://") for u in seen_urls)

            # 2. HTTPS fails -> falls back directly to official SEC exchange directory with real TALYX User-Agent
            seen_sec_urls: list[str] = []
            seen_sec_headers: list[dict] = []

            async def fake_bytes_sec(_sid, url, **kw):
                seen_sec_urls.append(url)
                assert not url.startswith("http://"), "plaintext HTTP must never be attempted"
                if url == SEC_EXCHANGE_TICKERS_URL:
                    seen_sec_headers.append(kw.get("headers") or {})
                    return json.dumps(sec_payload).encode("utf-8")
                raise MarketError("source_unavailable", "blocked", source_id="nasdaqtrader", status=403)

            monkeypatch.setattr(src.egress, "bytes", fake_bytes_sec)
            cands_sec, _ = await src.catalog("nasdaqtrader", {"markets": ["US"]}, "production", None)
            assert {c["code"] for c in cands_sec} == {"AAPL", "MSFT"}
            assert src.last_catalog_degraded is True
            assert seen_sec_headers
            assert seen_sec_headers[0].get("User-Agent") == "TALYX/1.0 (+https://github.com/TalyxTerminal/TalyxTerminal)"

            # 3. Failed catalog cooldown retry + route_changed() immediate retry
            old_ns = now_ns() - 20 * 60 * NS
            with m.identity._write:
                m.identity.db().execute(
                    "insert or replace into catalogs(venue, family, state, problem, loaded_at, revision) values(?,?,?,?,?,?)",
                    ("US", "listings", "failed", json.dumps({"code": "source_unavailable", "message": "down"}), old_ns, None),
                )
            retried = m.instruments.retry_failed_catalogs(force=False)
            assert len(retried) == 1
            await retried[0]
            state = next(c for c in m.identity.catalogs() if c["venue"] == "US")
            assert state["state"] == "ready"
            assert str(state.get("revision") or "").startswith("fallback:")

            # route_changed() retries fallback catalog immediately
            monkeypatch.setattr(src.egress, "bytes", fake_bytes_https)
            await m.route_changed()
            await asyncio.gather(*list(m.instruments._loads.values()), return_exceptions=True)
            state2 = next(c for c in m.identity.catalogs() if c["venue"] == "US")
            assert not str(state2.get("revision") or "").startswith("fallback:")
        finally:
            await m.close()

    asyncio.run(scenario())


def test_wave4_crypto_oicoin_okx_ccy_and_implied_price_conversion():
    # 1. OKX inverse contract preserves positive openInterestBase (ccy) -> open_interest_values returns coin base
    okx_inv = {"venueId": "okx", "contractOrientation": "inverse", "contractSize": "100"}
    base_oi, quote_oi = crypto_live.open_interest_values(
        {"openInterestAmount": 1000.0, "openInterestBase": 1.25, "openInterestValue": 100000.0},
        okx_inv,
    )
    assert base_oi == pytest.approx(1.25)
    assert quote_oi == pytest.approx(100000.0)

    # 2. Aggregate 1h oiCoin does NOT wipe to all-null when one venue lacks direct oiCoin;
    # converts via same-timestamp cross-exchange implied price (oiUsd / oiCoin)
    step = 3600 * NS
    t0 = int(datetime(2026, 12, 30, 0, 0, tzinfo=UTC).timestamp()) * NS
    ts = np.asarray([t0 + i * step for i in range(6)], dtype=np.int64)
    # Price = 100,000 USD/BTC on Binance -> OKX missing oiCoin with 50M USD converts to 500 BTC -> total 1500 BTC
    venue_series = {
        "binance": {
            "time": ts,
            "oiUsd": np.full(6, 100_000_000.0),
            "oiCoin": np.full(6, 1000.0),
            "oiUsdWeight": 100_000_000.0,
            "unitPrice": 100_000.0,
        },
        "okx": {
            "time": ts,
            "oiUsd": np.full(6, 50_000_000.0),
            "oiCoin": np.full(6, np.nan),
            "oiUsdWeight": 50_000_000.0,
            "unitPrice": 100_000.0,
        },
    }
    agg = compute_local_sum_aggregate_series(
        coin="BTC",
        metric="open_interest",
        timeframe="1h",
        start=int(ts[0]),
        end=int(ts[-1] + step),
        venue_series=venue_series,
    )
    assert agg["columns"]["oiUsd"] == [150_000_000.0] * 6
    assert agg["columns"]["oiCoin"] == [1500.0] * 6
    assert any("implied price" in w.lower() for w in agg["warnings"])


# ── Wave 5: Market 871 MB memory governance (Q-21) ──


def test_wave5_memory_governance_lazy_duckdb_lru_ccxt_eviction_and_subprocess_calendar(tmp_path: Path, monkeypatch):
    async def scenario():
        m = Market(None, tmp_path / "m_mem", sources=[])
        try:
            # 1. DuckDB is lazily initialized (None at startup), created on demand, and closed on idle release
            assert m.screener._duck is None
            with m.screener._duck_lock:
                duck = m.screener._get_duck()
                assert duck is not None
            m.screener._duck_last_used = time.monotonic() - 600.0
            m.screener._last_run_at = time.monotonic() - 600.0
            stats = m.screener.release_idle_resources(idle_seconds=300.0)
            assert stats["duckClosed"] == 1
            assert m.screener._duck is None

            # 2. Actions DocumentStore is unbounded (no hot-path thrash), MAX_POINTER_CACHE == 65536,
            #    MAX_BAR_CACHE_ENTRIES == 4, and explicit max_pointers still bounds LRU cleanly.
            from modules.market.backend.screener_parts.bar_loader import MAX_BAR_CACHE_ENTRIES
            from modules.market.backend.store import MAX_POINTER_CACHE

            assert m.actions.documents.max_cached is None
            assert MAX_POINTER_CACHE == 65536
            assert MAX_BAR_CACHE_ENTRIES == 4
            small_store = SeriesStore(tmp_path / "small_store", max_pointers=3)
            t0 = int(datetime(2026, 12, 1, tzinfo=UTC).timestamp()) * NS
            cols = {
                "time": np.asarray([t0], dtype=np.int64),
                "close_time": np.asarray([t0 + DAY_NS], dtype=np.int64),
                "open": np.asarray([10.0]), "high": np.asarray([11.0]),
                "low": np.asarray([9.0]), "close": np.asarray([10.5]), "volume": np.asarray([1.0]),
            }
            for i in range(5):
                small_store.write(SeriesKey(f"inst_{i}", "ohlcv", "last", "regular", "1d"), cols, source="test")
            assert len(small_store._pointers) <= 3

            # 3. CryptoSource catalog() releases temporary loader (does NOT cache in _clients) + evict_idle_clients()
            cs = CryptoSource(m)

            class _FakeClient:
                def __init__(self) -> None:
                    self.markets = {
                        "BTC/USDT": {
                            "id": "BTC-USDT", "symbol": "BTC/USDT", "base": "BTC", "quote": "USDT",
                            "settle": None, "type": "spot", "spot": True, "linear": None, "inverse": None,
                            "option": False, "contractSize": None, "expiry": None, "strike": None,
                            "optionType": None, "active": True, "info": {},
                        }
                    }
                    self.closed = False

                def load_markets(self):
                    return self.markets

                async def close(self):
                    self.closed = True

            monkeypatch.setattr("modules.market.backend.network.ccxt_client", lambda *a, **kw: _FakeClient())
            cands, _ = await cs.catalog("okx", {"venues": ["okx"]}, "production", None)
            assert len(cands) == 1
            assert ("okx", "production") not in cs._clients

            c_active = cs.client("okx", "production")
            cs._client_used_at[("okx", "production")] = time.monotonic() - 600.0
            evicted = await cs.evict_idle_clients(idle_seconds=300.0)
            assert evicted == 1
            assert c_active.closed is True
            assert ("okx", "production") not in cs._clients

            # 4. Market.release_idle_memory() runs end-to-end including Arrow pool trim
            rel = await m.release_idle_memory(idle_seconds=0.0)
            assert "evictedCryptoClients" in rel and "duckClosed" in rel
        finally:
            await m.close()

    asyncio.run(scenario())

    # 5. Subprocess cold calendar generation produces valid .npz cache cleanly + R2-I8 Windows CREATE_NO_WINDOW
    cal_dir = tmp_path / "cal_subproc"
    prev_dir = calendars.calendar_cache.get_cache_dir()
    calendars.set_cache_dir(cal_dir)
    calendars._bundle.cache_clear()
    try:
        fp = calendars._fingerprint("XNYS")
        built = calendars._build_bundle_subprocess("XNYS", fp)
        assert built is not None
        assert built.calendar_id == "XNYS"
        assert (cal_dir / "XNYS.npz").is_file()
        assert len(built.days) > 1000

        seen_flags: list[int] = []

        def spy_run(*_args, **kwargs):
            seen_flags.append(int(kwargs.get("creationflags", 0)))
            return SimpleNamespace(returncode=1, stdout="", stderr="stub")

        monkeypatch.setattr(calendars.subprocess, "run", spy_run)
        monkeypatch.setattr(calendars.sys, "platform", "win32")
        if not hasattr(calendars.subprocess, "CREATE_NO_WINDOW"):
            monkeypatch.setattr(calendars.subprocess, "CREATE_NO_WINDOW", 0x08000000, raising=False)
        calendars._build_bundle_subprocess("XNYS", fp)
        assert seen_flags == [calendars.subprocess.CREATE_NO_WINDOW]
    finally:
        calendars.set_cache_dir(prev_dir)
        calendars._bundle.cache_clear()


def test_r2_b2_crypto_pro_active_streams_protected_from_idle_eviction(tmp_path: Path, monkeypatch):
    async def scenario():
        m = Market(None, tmp_path / "m_pro_active", sources=[])
        cs = CryptoSource(m)
        try:
            gate = asyncio.Event()

            class _FakeProClient:
                def __init__(self) -> None:
                    self.id = "bybit"
                    self.markets = {
                        "BTC/USDT": {
                            "id": "BTCUSDT", "symbol": "BTC/USDT", "base": "BTC", "quote": "USDT",
                            "settle": None, "type": "spot", "spot": True, "linear": None, "inverse": None,
                            "option": False, "contractSize": None, "expiry": None, "strike": None,
                            "optionType": None, "active": True, "info": {},
                        }
                    }
                    self.closed = False
                    self.calls = 0

                def set_markets_from_exchange(self, _other):
                    pass

                async def watch_ohlcv(self, _sym, _tf, _since, _limit, _params):
                    self.calls += 1
                    if self.calls == 1:
                        return [[1_700_000_000_000, 100.0, 105.0, 99.0, 104.0, 10.0]]
                    await gate.wait()
                    return [[1_700_000_060_000, 104.0, 106.0, 103.0, 105.0, 12.0]]

                async def close(self):
                    self.closed = True

            pro_inst = _FakeProClient()
            main_thread_id = threading.get_ident()
            pro_import_threads: list[int] = []

            def spy_import_ccxt_pro() -> None:
                pro_import_threads.append(threading.get_ident())

            monkeypatch.setattr("modules.market.backend.sources.crypto._ccxt_pro_ready", False)
            monkeypatch.setattr("modules.market.backend.sources.crypto._import_ccxt_pro", spy_import_ccxt_pro)
            monkeypatch.setattr("modules.market.backend.network.ccxt_client", lambda *a, **kw: pro_inst)
            cs._clients[("bybit", "production")] = pro_inst

            target = Target(
                instrument={
                    "instrumentId": "vi1_" + "c" * 64,
                    "venueId": "bybit",
                    "symbol": "BTC/USDT",
                    "marketType": "spot",
                    "contractOrientation": "none",
                },
                codes=[],
                environment="production",
            )

            gen = cs.live("bybit", target, "bars", "1m", "last")
            first = await gen.__anext__()
            assert first["type"] == "subscribed"
            assert pro_import_threads and pro_import_threads[0] != main_thread_id
            assert cs._pro_active.get(("bybit", "production")) == 1

            # Age _pro_used_at past 300s while stream is still open -> MUST NOT evict!
            cs._pro_used_at[("bybit", "production")] = time.monotonic() - 600.0
            evicted = await cs.evict_idle_clients(idle_seconds=300.0)
            assert evicted == 0
            assert pro_inst.closed is False
            assert ("bybit", "production") in cs._pro

            # Close stream -> refcount clears and _pro_used_at refreshes so immediate eviction still skips.
            await gen.aclose()
            assert cs._pro_active.get(("bybit", "production"), 0) == 0
            assert await cs.evict_idle_clients(idle_seconds=300.0) == 0
            assert pro_inst.closed is False

            # Once idle exceeds threshold after close -> cleanly evicted and closed.
            cs._pro_used_at[("bybit", "production")] = time.monotonic() - 600.0
            evicted_after = await cs.evict_idle_clients(idle_seconds=300.0)
            assert evicted_after == 1
            assert pro_inst.closed is True
            assert ("bybit", "production") not in cs._pro
        finally:
            await cs.close()
            await m.close()

    asyncio.run(scenario())


def test_r2_i2_board_soft_degraded_wait_false_and_stale_full_snapshot_cleared(tmp_path: Path):
    cn_10 = [f"{600000 + i}.SH" for i in range(10)]
    hk_10 = [f"00{700 + i}.HK" for i in range(10)]
    tc_cn_partial = "".join(
        f'v_sh{600000 + i}="1~股{i}~{600000 + i}~10.00~9.90~9.95~1000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261230150000~0.10~1.01~10.10~9.90~10.00/1000/1000000~1000~100~0~0";\n'
        for i in range(4)  # 4/10 = 40% -> sample
    ).encode("gb18030")
    tc_cn_full = "".join(
        f'v_sh{600000 + i}="1~股{i}~{600000 + i}~10.00~9.90~9.95~1000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261230150000~0.10~1.01~10.10~9.90~10.00/1000/1000000~1000~100~0~0";\n'
        for i in range(10)  # 10/10 -> full
    ).encode("gb18030")
    tc_hk_partial = "".join(
        f'v_hk00{700 + i}="100~港股{i}~00{700 + i}~100.00~99.00~99.50~5000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026/12/30 16:00:00~1.00~1.01~101.00~99.00~100.00/5000/500000~5000~500000~0~0";\n'
        for i in range(4)  # 4/10 = 40% -> sample
    ).encode("gb18030")
    tc_hk_full = "".join(
        f'v_hk00{700 + i}="100~港股{i}~00{700 + i}~100.00~99.00~99.50~5000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026/12/30 16:00:00~1.00~1.01~101.00~99.00~100.00/5000/500000~5000~500000~0~0";\n'
        for i in range(10)  # 10/10 -> full
    ).encode("gb18030")
    yahoo_spark_us = json.dumps({
        "spark": {
            "result": [{
                "symbol": "AAPL",
                "response": [{
                    "meta": {"symbol": "AAPL", "chartPreviousClose": 248.0, "regularMarketPrice": 250.0},
                    "timestamp": [1767100000],
                    "indicators": {"quote": [{"close": [250.0]}]},
                }],
            }]
        }
    }).encode("utf-8")

    async def scenario():
        m = Market(None, tmp_path / "m_r2_i2")
        try:
            m.identity.upsert_listings("CN", [{"code": c, "name": c, "assetClass": "equity"} for c in cn_10], source="test")
            m.identity.upsert_listings("HK", [{"code": c, "name": c, "assetClass": "equity"} for c in hk_10], source="test")
            with _LocalHttpServer({
                "/em_fail": (403, "text/plain", b"blocked"),
                "/tc_cn_full": (200, "text/plain", tc_cn_full),
                "/tc_cn_partial": (200, "text/plain", tc_cn_partial),
                "/tc_hk_full": (200, "text/plain", tc_hk_full),
                "/tc_hk_partial": (200, "text/plain", tc_hk_partial),
                "/nasdaq_fail": (403, "text/plain", b"blocked"),
                "/yahoo_spark": (200, "application/json", yahoo_spark_us),
            }) as srv:
                m.board.cn_stock_clist_url = f"{srv.base_url}/em_fail"
                m.board.hk_snapshot_url = f"{srv.base_url}/em_fail"

                # 1. Seed full snapshots first (10/10)
                m.board.tencent_quote_url = f"{srv.base_url}/tc_cn_full?q="
                await m.board.refresh_cn_all_if_stale(wait=True, force=True)
                assert len(m.board._cn_all_snapshot) == 10
                m.board.tencent_quote_url = f"{srv.base_url}/tc_hk_full?q="
                await m.board.refresh_hk_snapshot_if_stale(wait=True, force=True)
                assert len(m.board._hk_all_snapshot["rows"]) == 10

                # 2. Transient partial glitch while full snapshot is recent MUST preserve healthy full snapshot!
                m.board.tencent_quote_url = f"{srv.base_url}/tc_cn_partial?q="
                await m.board.refresh_cn_all_if_stale(wait=False, force=True)
                cn_task = m.board._cache.tasks.get("cn_all")
                if cn_task is not None:
                    await cn_task
                assert len(m.board._cn_all_snapshot) == 10
                assert m.board._localized_error("cn_all") is not None
                cn_ov_preserved = await m.board.overview({"market": "a-shares"}, None)
                assert cn_ov_preserved["breadth"]["scope"] == "full"

                # Once full snapshot ages past grace window, partial fallback clears stale full snapshot honestly.
                m.board._cn_all_full_at = time.monotonic() - 600.0
                await m.board.refresh_cn_all_if_stale(wait=False, force=True)
                cn_task2 = m.board._cache.tasks.get("cn_all")
                if cn_task2 is not None:
                    await cn_task2
                assert m.board._cn_all_snapshot == []
                assert m.board._localized_error("cn_all") is not None
                cn_ov = await m.board.overview({"market": "a-shares"}, None)
                assert cn_ov["breadth"]["scope"] == "sample"
                assert cn_ov["breadth"]["sampleSize"] == 4
                assert "cn_all" in cn_ov["errors"]

                # Same for HK: preserve recent full snapshot on transient glitch, clear once stale.
                m.board.tencent_quote_url = f"{srv.base_url}/tc_hk_partial?q="
                await m.board.refresh_hk_snapshot_if_stale(wait=False, force=True)
                hk_task = m.board._cache.tasks.get("hk_snapshot")
                if hk_task is not None:
                    await hk_task
                assert len(m.board._hk_all_snapshot["rows"]) == 10
                assert m.board._localized_error("hk_snapshot") is not None
                hk_ov_preserved = await m.board.overview({"market": "hk"}, None)
                assert hk_ov_preserved["breadth"]["scope"] == "full"

                m.board._hk_all_full_at = time.monotonic() - 600.0
                await m.board.refresh_hk_snapshot_if_stale(wait=False, force=True)
                hk_task2 = m.board._cache.tasks.get("hk_snapshot")
                if hk_task2 is not None:
                    await hk_task2
                assert m.board._hk_all_snapshot["rows"] == []
                assert m.board._localized_error("hk_snapshot") is not None
                hk_ov = await m.board.overview({"market": "hk"}, None)
                assert hk_ov["breadth"]["scope"] == "sample"
                assert hk_ov["breadth"]["sampleSize"] == 4
                assert "hk_snapshot" in hk_ov["errors"]

                # 3. US wait=False degraded fallback records errors["us_top"] in background _runner!
                m.board.us_nasdaq_screener_url = f"{srv.base_url}/nasdaq_fail"
                m.board.yahoo_spark_url = f"{srv.base_url}/yahoo_spark"
                await m.board.refresh_us_top_if_stale(wait=False, force=True)
                us_task = m.board._cache.tasks.get("us_top")
                if us_task is not None:
                    await us_task
                assert m.board._localized_error("us_top") is not None
                assert m.board._us_breadth_meta["scope"] == "sample"
        finally:
            await m.close()

    asyncio.run(scenario())


def test_review_reference_close_holiday_cache_concurrency_and_board_precious_invariants(
    tmp_path: Path, monkeypatch
):
    async def scenario():
        m = Market(None, tmp_path / "m_ref_invariants", sources=[])
        duka = DukascopySource(m)
        m.registry.add(duka)
        await m.start(load_catalogs=False)
        try:
            xau_id = m.identity.find_code("FX", "XAUUSD")
            assert xau_id is not None
            xau_rec = m.identity.record(xau_id)
            assert xau_rec is not None
            key_1d = SeriesKey(xau_id, "ohlcv", "last", "continuous", "1d")

            # 1. Holiday bridging on FX_24_5: Dec 24 traded, Dec 25 (Fri Christmas) empty.
            #    Without fetched span covering Dec 25 -> rejected (None); with confirmed span -> bridges cleanly!
            dec_o, dec_c = calendars.bar_grid(
                "FX_24_5",
                "1d",
                int(datetime(2026, 12, 23, 0, 0, tzinfo=UTC).timestamp()) * NS,
                int(datetime(2026, 12, 29, 0, 0, tzinfo=UTC).timestamp()) * NS,
                "continuous",
            )
            # FX_24_5 opens at prior-day 17:00 NY (22:00 UTC), so dec_o[0]=Thu Dec 24, dec_o[1]=Fri Dec 25, dec_o[2]=Mon Dec 28.
            assert calendars.trading_day_iso("FX_24_5", int(dec_o[0])) == "2026-12-24"
            assert calendars.trading_day_iso("FX_24_5", int(dec_o[1])) == "2026-12-25"
            as_of_mon28 = int(datetime(2026, 12, 28, 12, 0, tzinfo=UTC).timestamp()) * NS
            m.store.write(
                key_1d,
                {
                    "time": dec_o[0:1],
                    "close_time": dec_c[0:1],
                    "open": np.asarray([2610.0]),
                    "high": np.asarray([2625.0]),
                    "low": np.asarray([2605.0]),
                    "close": np.asarray([2620.0]),
                    "volume": np.asarray([100.0]),
                },
                fetched=[(int(dec_o[0]), int(dec_c[0]))],
                source="dukascopy",
            )
            assert reference_close.previous_close_cached(m, xau_rec, as_of_mon28) is None

            # Confirm Dec 25 empty via store.write(none=...) -> bumps store.version, invalidates cache, bridges holiday!
            m.store.write(key_1d, None, none=[(int(dec_o[1]), int(dec_c[1]))], source="dukascopy")
            bridged = reference_close.previous_close_cached(m, xau_rec, as_of_mon28)
            assert bridged is not None and bridged[0] == pytest.approx(2620.0)

            # Multi-year stale bar is rejected in O(1) without scanning years of calendar grids.
            as_of_years_later = int(datetime(2030, 6, 15, 12, 0, tzinfo=UTC).timestamp()) * NS
            assert reference_close.previous_close_cached(m, xau_rec, as_of_years_later) is None

            # 2. Actions write invalidates per-Market cache (split rescales prior close into current raw space).
            aapl_id = m.identity.upsert_listings(
                "US",
                [{"code": "SPLT", "name": "Split Corp", "assetClass": "equity", "calendarId": "XNYS"}],
                source="test",
            )[0]
            aapl_rec = m.identity.record(aapl_id)
            assert aapl_rec is not None
            us_o, us_c = calendars.bar_grid(
                "XNYS",
                "1d",
                int(datetime(2026, 12, 28, 0, 0, tzinfo=UTC).timestamp()) * NS,
                int(datetime(2026, 12, 31, 0, 0, tzinfo=UTC).timestamp()) * NS,
                "regular",
            )
            # us_o[0] = Mon Dec 28, us_o[1] = Tue Dec 29, us_o[2] = Wed Dec 30
            as_of_us_dec29 = int(us_o[1]) + 15 * 3600 * NS
            aapl_key = SeriesKey(aapl_id, "ohlcv", "last", "regular", "1d")
            m.store.write(
                aapl_key,
                {
                    "time": us_o[:1],
                    "close_time": us_c[:1],
                    "open": np.asarray([200.0]),
                    "high": np.asarray([205.0]),
                    "low": np.asarray([198.0]),
                    "close": np.asarray([200.0]),
                    "volume": np.asarray([1000.0]),
                },
                fetched=[(int(us_o[0]), int(us_c[0]))],
                source="yfinance",
            )
            before_split = reference_close.previous_close_cached(m, aapl_rec, as_of_us_dec29)
            assert before_split is not None and before_split[0] == pytest.approx(200.0)
            # 2-for-1 split effective on Dec 29 session open -> prior raw close 200 maps to 100!
            m.actions.write(
                aapl_id,
                [{"exDate": str(int(us_o[1])), "kind": "split", "ratio": "2"}],
                start=int(us_o[0]),
                end=int(us_c[1]),
                source="yfinance",
                revision=1,
            )
            after_split = reference_close.previous_close_cached(m, aapl_rec, as_of_us_dec29)
            assert after_split is not None and after_split[0] == pytest.approx(100.0)

            # 3. Watchlist precious overlay MUST clear stale local prev/pct when live BBO has no valid previous_close,
            #    and reject wrong-session cached pctx["prev"].
            as_of_stale_check = int(datetime(2027, 2, 10, 12, 0, tzinfo=UTC).timestamp()) * NS
            m.board._precious_quotes["XAUUSD"] = {"last": 2800.0, "asOf": as_of_stale_check}
            m.board._precious_context["XAUUSD"] = {
                "prev": 2620.0,
                "sessionOpen": reference_close.current_session_open_ns("FX_24_5", as_of_mon28),
                "spark": [2790.0],
            }
            wl_item: dict = {"last": 2500.0, "prev": 2400.0, "pct": 4.17}
            m.board._watchlist._overlay_precious_metric(wl_item, "XAUUSD", xau_rec)
            assert wl_item["last"] == 2800.0
            assert wl_item["prev"] is None
            assert wl_item["pct"] is None

            ov_base: dict = {"last": 2500.0, "prev": 2400.0, "pct": 4.17, "spark": [], "intradaySpark": []}
            m.board._global._overlay_global_precious(ov_base, "XAUUSD", xau_rec)
            assert ov_base["last"] == 2800.0
            assert ov_base["prev"] is None
            assert ov_base["pct"] is None

            # 4. Global refresh runs _fetch_precious_bbo before _fetch_precious_context so weekend asOf is ready.
            call_order: list[str] = []

            async def fake_bbo(code: str, *, force: bool = False):
                del force
                call_order.append(f"bbo:{code}")
                m.board._precious_quotes[code] = {"last": 2646.2, "asOf": int(dec_o[1]) + 3600 * NS}
                return m.board._precious_quotes[code]

            async def fake_ctx(code: str, *, force: bool = False):
                del force
                assert "asOf" in (m.board._precious_quotes.get(code) or {})
                call_order.append(f"ctx:{code}")
                return {}

            monkeypatch.setattr(m.board, "_fetch_precious_bbo", fake_bbo)
            monkeypatch.setattr(m.board, "_fetch_precious_context", fake_ctx)
            await m.board._global._refresh_global_targets(
                {
                    "y_syms": [],
                    "spark_err_key": "",
                    "tc_pairs": [],
                    "tw_syms": [],
                    "precious": ["XAUUSD"],
                    "crypto_venues": set(),
                    "crypto_pairs": [],
                },
                force=True,
            )
            assert call_order == ["bbo:XAUUSD", "ctx:XAUUSD"]

            # 5. Quotes.current() enriches multiple instruments concurrently (not sequentially).
            xag_id = m.identity.find_code("FX", "XAGUSD")
            assert xag_id is not None
            xag_rec = m.identity.record(xag_id)
            assert xag_rec is not None

            async def fake_duka_quotes(_sid, targets, _basis):
                return {
                    t_item.instrument["instrumentId"]: {
                        "quote": {
                            "price": "100.00",
                            "last": "100.00",
                            "asOf": str(as_of_mon28),
                            "delayed": False,
                        }
                    }
                    for t_item in targets
                }

            monkeypatch.setattr(duka, "quotes", fake_duka_quotes)
            # Mark dukascopy as supporting quotes in descriptor for Quotes.current() routing
            m.registry.entry("dukascopy").coverage = await duka.describe("dukascopy")
            entered = 0
            both_entered = asyncio.Event()

            async def barrier_prev(_mkt, _inst, _as_of):
                nonlocal entered
                entered += 1
                if entered >= 2:
                    both_entered.set()
                await asyncio.wait_for(both_entered.wait(), timeout=2.0)
                return (99.0, int(dec_o[1]))

            monkeypatch.setattr("modules.market.backend.quotes.ensure_precious_previous_close", barrier_prev)
            cur = await m.quotes.current({"instruments": [xau_rec, xag_rec], "environment": "production"})
            assert len(cur["items"]) == 2
            assert all(it["quote"]["change"] == "1" for it in cur["items"])
        finally:
            await m.close()

    asyncio.run(scenario())


def test_review_trade_hub_ensure_ccxt_pro_and_em_partial_preserved_over_smaller_tencent(
    tmp_path: Path, monkeypatch
):
    async def scenario():
        m = Market(None, tmp_path / "m_review_hub_em", sources=[])
        try:
            # 1. TradeStreamHub._pump() imports ccxt.pro off the event loop thread before touching pro_client.
            cs = CryptoSource(m)
            main_tid = threading.get_ident()
            seen_tids: list[int] = []

            def spy_import_pro() -> None:
                seen_tids.append(threading.get_ident())

            class _FakeTradePro:
                def __init__(self) -> None:
                    self.calls = 0

                async def watch_trades(self, _sym):
                    self.calls += 1
                    if self.calls == 1:
                        return [{"id": "t1", "timestamp": 1_700_000_000_000, "price": 100.0, "amount": 0.5, "side": "buy"}]
                    raise StopAsyncIteration

                async def close(self):
                    pass

            pro_client = _FakeTradePro()
            monkeypatch.setattr("modules.market.backend.sources.crypto._ccxt_pro_ready", False)
            monkeypatch.setattr("modules.market.backend.sources.crypto._import_ccxt_pro", spy_import_pro)
            monkeypatch.setattr("modules.market.backend.network.ccxt_client", lambda *a, **kw: pro_client)
            target = Target(
                instrument={
                    "instrumentId": "vi1_" + "d" * 64,
                    "venueId": "bybit",
                    "symbol": "BTC/USDT",
                    "marketType": "spot",
                    "contractOrientation": "none",
                },
                codes=[],
                environment="production",
            )
            evts = [ev async for ev in cs._trade_hub.events("bybit", target)]
            assert seen_tids and seen_tids[0] != main_tid
            assert any(e.get("type") == "trades" for e in evts)
            await cs.close()

            # 2. CN: Eastmoney 6/10 partial MUST NOT be downgraded to Tencent 2/10 partial.
            cn_10 = [f"{600000 + i}.SH" for i in range(10)]
            m.identity.upsert_listings("CN", [{"code": c, "name": c, "assetClass": "equity"} for c in cn_10], source="test")
            em_cn_6 = json.dumps({
                "data": {
                    "diff": [
                        {"f12": f"{600000 + i}", "f13": 1, "f14": f"股{i}", "f2": 10.0, "f3": 1.0, "f5": 100, "f6": 100000}
                        for i in range(6)
                    ]
                }
            }).encode("utf-8")
            tc_cn_2 = "".join(
                f'v_sh{600000 + i}="1~股{i}~{600000 + i}~10.00~9.90~9.95~1000~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261230150000~0.10~1.01~10.10~9.90~10.00/1000/1000000~1000~100~0~0";\n'
                for i in range(2)
            ).encode("gb18030")
            with _LocalHttpServer({
                "/em_cn_6": (200, "application/json", em_cn_6),
                "/tc_cn_2": (200, "text/plain", tc_cn_2),
            }) as srv:
                m.board.cn_stock_clist_url = f"{srv.base_url}/em_cn_6"
                m.board.tencent_quote_url = f"{srv.base_url}/tc_cn_2?q="
                await m.board.refresh_cn_all_if_stale(wait=True, force=True)
                assert m.board._cn_all_snapshot == []
                assert len(m.board._cn_all_sample_snapshot) == 6
                assert m.board._cn_all_meta["sampleSize"] == 6
        finally:
            await m.close()

    asyncio.run(scenario())
