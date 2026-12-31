"""macOS hardening tests for Quant: XGBoost libomp rewrite/fallback, worker_pool track=False,
symlinked roots + OS metadata in object_params/snapshot_import/project_paths, pip3 blocking, POSIX killpg.
"""
from __future__ import annotations

import logging
import os
import signal
import struct
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from talyx_sdk import ContractError

from modules.quant.backend import (
    market_inputs,
    ml_extras,
    object_params,
    project_paths,
    snapshot_import,
    worker_pool,
)
from modules.quant.backend.notebook_kernel_protocol import InterruptEvent
from modules.quant.backend.notebook_service import blocked_install
from modules.quant.native import ml_runtime


def _build_thin_macho(
    dylib_commands: list[tuple[int, str]],
    *,
    is_64: bool = True,
    little_endian: bool = True,
) -> bytes:
    """Build a minimal valid thin Mach-O binary carrying the given dylib load commands."""
    endian = "<" if little_endian else ">"
    magic = 0xFEEDFACF if is_64 else 0xFEEDFACE
    align = 8 if is_64 else 4
    cmds = bytearray()
    for cmd_id, path_str in dylib_commands:
        name_bytes = path_str.encode("utf-8") + b"\x00"
        name_offset = 24
        raw_size = name_offset + len(name_bytes)
        cmdsize = (raw_size + align - 1) // align * align
        pad = b"\x00" * (cmdsize - raw_size)
        cmds += struct.pack(f"{endian}6I", cmd_id, cmdsize, name_offset, 0, 0x00010000, 0x00010000)
        cmds += name_bytes + pad
    if is_64:
        header = struct.pack(f"{endian}8I", magic, 0x0100000C, 0, 6, len(dylib_commands), len(cmds), 0, 0)
    else:
        header = struct.pack(f"{endian}7I", magic, 7, 3, 6, len(dylib_commands), len(cmds), 0)
    return header + bytes(cmds)


def _build_fat_macho(slices: list[bytes]) -> bytes:
    """Wrap one or more thin Mach-O slices in a Universal (fat 32) Mach-O container."""
    header_size = 8 + len(slices) * 20
    offset = header_size
    entries = bytearray()
    body = bytearray()
    for idx, slc in enumerate(slices):
        entries += struct.pack(">5I", 0x0100000C if idx == 0 else 0x01000007, 0, offset, len(slc), 12)
        body += slc
        offset += len(slc)
    return struct.pack(">2I", 0xCAFEBABE, len(slices)) + bytes(entries) + bytes(body)


def test_macho_parser_reads_thin_and_fat_dylib_load_commands_without_subprocesses(tmp_path: Path) -> None:
    thin64 = tmp_path / "thin64.dylib"
    thin64.write_bytes(
        _build_thin_macho(
            [
                (0x0000000D, "@rpath/libxgboost.dylib"),  # LC_ID_DYLIB (ignored)
                (0x0000000C, "/opt/homebrew/opt/libomp/lib/libomp.dylib"),  # LC_LOAD_DYLIB
                (0x80000018, "/usr/lib/libSystem.B.dylib"),  # LC_LOAD_WEAK_DYLIB
            ],
            is_64=True,
            little_endian=True,
        )
    )
    assert ml_extras.parse_macho_load_dylibs(thin64) == [
        "/opt/homebrew/opt/libomp/lib/libomp.dylib",
        "/usr/lib/libSystem.B.dylib",
    ]

    thin32_be = tmp_path / "thin32_be.dylib"
    thin32_be.write_bytes(
        _build_thin_macho(
            [(0x0000000C, "/usr/local/opt/libomp/lib/libomp.dylib")],
            is_64=False,
            little_endian=False,
        )
    )
    assert ml_extras.parse_macho_load_dylibs(thin32_be) == ["/usr/local/opt/libomp/lib/libomp.dylib"]

    fat = tmp_path / "universal.dylib"
    fat.write_bytes(_build_fat_macho([thin64.read_bytes(), thin32_be.read_bytes()]))
    assert ml_extras.parse_macho_load_dylibs(fat) == [
        "/opt/homebrew/opt/libomp/lib/libomp.dylib",
        "/usr/lib/libSystem.B.dylib",
        "/usr/local/opt/libomp/lib/libomp.dylib",
    ]


def test_macos_xgboost_libomp_already_relative_runs_zero_subprocesses(tmp_path: Path) -> None:
    staging_site = tmp_path / "staging" / "site-packages"
    dylib = staging_site / "xgboost" / "lib" / "libxgboost.dylib"
    dylib.parent.mkdir(parents=True)
    dylib.write_bytes(
        _build_thin_macho([
            (0x0000000C, "libomp.dylib"),
            (0x0000000C, "/usr/lib/libSystem.B.dylib"),
        ])
    )
    bundled = tmp_path / "bundled" / "libomp.dylib"
    bundled.parent.mkdir(parents=True)
    bundled.write_bytes(b"bundled-omp")

    def fail_if_any_subprocess(cmd):
        raise AssertionError(f"Already-relative libomp.dylib must invoke zero subprocesses, got: {cmd}")

    meta = ml_extras.reconcile_macos_xgboost_libomp(
        staging_site,
        bundled_libomp=str(bundled),
        run_cmd=fail_if_any_subprocess,
        tool_exists=lambda _p: True,
    )
    assert meta == {"openmpStrategy": "default"}


def test_macos_xgboost_libomp_always_rewrites_external_to_bare_name_and_codesigns(tmp_path: Path) -> None:
    """Rewrites /opt/homebrew/.../libomp.dylib (and /usr/local/...) to bare 'libomp.dylib' even when
    Homebrew libomp does not currently exist on disk, avoiding hardcoded ephemeral TALYX.app paths."""
    staging_site = tmp_path / "staging" / "site-packages"
    dylib = staging_site / "xgboost" / "lib" / "libxgboost.dylib"
    dylib.parent.mkdir(parents=True)
    missing_homebrew_omp = "/opt/homebrew/opt/libomp/lib/libomp.dylib"
    missing_usr_local_omp = "/usr/local/opt/libomp/lib/libomp.dylib"
    dylib.write_bytes(
        _build_thin_macho([
            (0x0000000C, missing_homebrew_omp),
            (0x0000000C, missing_usr_local_omp),
            (0x0000000C, "/usr/lib/libSystem.B.dylib"),
        ])
    )

    bundled = tmp_path / "TALYX.app" / "Contents" / "Resources" / "lib" / "libomp.dylib"
    bundled.parent.mkdir(parents=True)
    bundled.write_bytes(b"bundled-omp")

    commands: list[list[str]] = []

    def fake_run(cmd):
        commands.append(list(cmd))
        if cmd[0].endswith("xcode-select"):
            return (0, "/Library/Developer/CommandLineTools\n", "")
        return (0, "", "")

    meta = ml_extras.reconcile_macos_xgboost_libomp(
        staging_site,
        bundled_libomp=str(bundled),
        run_cmd=fake_run,
        tool_exists=lambda _p: True,
    )
    assert meta["openmpStrategy"] == "rewritten"
    assert meta["rewrittenFrom"] == [missing_homebrew_omp, missing_usr_local_omp]
    assert meta["rewrittenTo"] == "libomp.dylib"
    assert not any("otool" in c[0] for c in commands)
    assert commands[0] == ["/usr/bin/xcode-select", "-p"]
    assert ["/usr/bin/install_name_tool", "-change", missing_homebrew_omp, "libomp.dylib", str(dylib)] in commands
    assert ["/usr/bin/install_name_tool", "-change", missing_usr_local_omp, "libomp.dylib", str(dylib)] in commands
    assert not any("TALYX.app" in arg for cmd in commands for arg in cmd)
    assert ["/usr/bin/codesign", "--force", "--sign", "-", str(dylib)] in commands


def test_macos_xgboost_libomp_unpackaged_without_bundled_libomp_does_not_rewrite(tmp_path: Path) -> None:
    """Unpackaged dev Macs without a bundled TALYX_LIBOMP_PATH must NOT rewrite /opt/homebrew/... to bare libomp.dylib."""
    staging_site = tmp_path / "staging" / "site-packages"
    dylib = staging_site / "xgboost" / "lib" / "libxgboost.dylib"
    dylib.parent.mkdir(parents=True)
    dylib.write_bytes(
        _build_thin_macho([
            (0x0000000C, "/opt/homebrew/opt/libomp/lib/libomp.dylib"),
            (0x0000000C, "/usr/lib/libSystem.B.dylib"),
        ])
    )

    def fail_if_called(cmd):
        raise AssertionError(f"Unpackaged Mac without bundled libomp must not invoke subprocesses, got: {cmd}")

    meta = ml_extras.reconcile_macos_xgboost_libomp(
        staging_site,
        bundled_libomp="",
        run_cmd=fail_if_called,
        tool_exists=lambda _p: True,
    )
    assert meta == {"openmpStrategy": "default"}


def test_macos_xgboost_libomp_without_clt_skips_stubs_and_preloads_only_bundled_libomp(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    staging_site = tmp_path / "staging" / "site-packages"
    dylib = staging_site / "xgboost" / "lib" / "libxgboost.dylib"
    dylib.parent.mkdir(parents=True)
    homebrew_omp = tmp_path / "homebrew" / "libomp.dylib"
    homebrew_omp.parent.mkdir(parents=True)
    homebrew_omp.write_bytes(b"homebrew-omp")
    dylib.write_bytes(_build_thin_macho([(0x0000000C, str(homebrew_omp))]))
    bundled_omp = tmp_path / "bundled" / "libomp.dylib"
    bundled_omp.parent.mkdir(parents=True)
    bundled_omp.write_bytes(b"bundled-omp")

    # Even when /usr/bin/install_name_tool & /usr/bin/codesign stubs exist on disk,
    # xcode-select -p returning non-zero MUST prevent calling the stubs (which would pop the macOS CLT dialog).
    seen_cmds: list[list[str]] = []

    def fake_run(cmd):
        seen_cmds.append(list(cmd))
        if cmd[0].endswith("xcode-select"):
            return (2, "", "xcode-select: error: unable to get active developer directory")
        raise AssertionError(f"Must not invoke CLT stub when xcode-select -p fails: {cmd}")

    with caplog.at_level(logging.WARNING, logger="modules.quant.backend.ml_extras"):
        meta = ml_extras.reconcile_macos_xgboost_libomp(
            staging_site,
            bundled_libomp=str(bundled_omp),
            run_cmd=fake_run,
            tool_exists=lambda _p: True,
        )
    assert seen_cmds == [["/usr/bin/xcode-select", "-p"]]
    assert meta == {"openmpStrategy": "default"}
    assert any("Xcode Command Line Tools" in rec.message for rec in caplog.records)

    # Runtime preloads ONLY bundled TALYX_LIBOMP_PATH cleanly (never Homebrew libomp fallback).
    loaded: list[tuple[str, int]] = []
    result = ml_runtime.preload_macos_libomp(
        str(bundled_omp),
        platform_name="darwin",
        loader=lambda path, mode=0: loaded.append((path, mode)),
    )
    assert Path(result or "").resolve() == bundled_omp.resolve()
    assert len(loaded) == 1
    assert Path(loaded[0][0]).resolve() == bundled_omp.resolve()


def test_require_match_handles_unavailable_status_and_missing_instrument() -> None:
    with pytest.raises(ContractError) as exc_info:
        market_inputs.require_match({
            "status": "unavailable",
            "symbol": "okx:BTC/USDT",
            "instrument": None,
            "problem": {"code": "source_unavailable", "message": "OKX is unreachable from this network."},
        })
    assert exc_info.value.code == "unavailable"
    assert exc_info.value.message == "OKX is unreachable from this network."
    assert exc_info.value.details["symbol"] == "okx:BTC/USDT"

    with pytest.raises(ContractError) as exc_missing:
        market_inputs.require_match({
            "status": "unavailable",
            "symbol": "AAPL",
            "instrument": None,
            "problem": None,
        })
    assert exc_missing.value.code == "unavailable"
    assert "AAPL" in exc_missing.value.message


def test_worker_pool_opens_shared_memory_with_track_false(monkeypatch: pytest.MonkeyPatch) -> None:
    import numpy as np

    seen_kwargs: list[dict] = []

    class FakeShm:
        def __init__(self, *, name, **kwargs):
            seen_kwargs.append({"name": name, **kwargs})
            self.buf = memoryview(bytearray(np.array([1.0, 2.0], dtype=np.float64).tobytes()))
            self.closed = False

        def close(self):
            self.closed = True

    monkeypatch.setattr(worker_pool.shared_memory, "SharedMemory", FakeShm)

    class _Queue:
        def __init__(self, items):
            self._items = list(items)
            self.out = []

        def get(self):
            return self._items.pop(0)

        def put(self, value):
            self.out.append(value)

    import sys

    fake_mod = SimpleNamespace(double_sum=lambda payload, arrays: float(arrays["x"].sum()) * payload["mul"])
    monkeypatch.setitem(sys.modules, "_fake_worker_mod", fake_mod)
    tq = _Queue([
        ("job-1", "_fake_worker_mod", "double_sum", {"mul": 3}, {"x": {"name": "shm-test", "shape": [2], "dtype": "float64"}}),
        None,
    ])
    rq = _Queue([])
    worker_pool._worker_main(tq, rq)
    assert seen_kwargs == [{"name": "shm-test", "track": False}]
    assert rq.out == [("job-1", True, 9.0)]


def test_object_params_and_project_paths_filter_os_metadata_and_tolerate_resolved_root(tmp_path: Path) -> None:
    proj = tmp_path / "proj"
    proj.mkdir()
    (proj / "main.py").write_text("import talyx_quant as q\nN = q.param('n', 5)\n", encoding="utf-8")
    (proj / "._main.py").write_text("not python \x00", encoding="utf-8")
    (proj / ".DS_Store").write_bytes(b"\x00\x01")
    macosx = proj / "__MACOSX"
    macosx.mkdir()
    (macosx / "ghost.py").write_text("import talyx_quant as q\nX = q.param('x', 1)\n", encoding="utf-8")

    params, errors = object_params.project_parameters(proj, "main.py")
    assert errors == []
    assert [p["name"] for p in params] == ["n"]

    ident = project_paths.source_identity(proj)
    assert list(ident.keys()) == ["main.py"]


def test_snapshot_import_uses_resolve_within_root_and_rejects_os_metadata(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    data_dir = tmp_path / "quant-data"
    data_dir.mkdir()
    csv_file = ws / "signals.csv"
    csv_file.write_text("date,symbol,value\n2025-01-02,AAPL,1.0\n", encoding="utf-8")

    resolved, is_staging = snapshot_import.resolve_import_path(
        "signals.csv",
        workspace_root=ws,
        data_dir=data_dir,
    )
    assert resolved == csv_file.resolve()
    assert is_staging is False

    # Rejects OS metadata files cleanly.
    meta = ws / "._signals.csv"
    meta.write_text("x", encoding="utf-8")
    with pytest.raises(Exception) as exc_info:
        snapshot_import.resolve_import_path("._signals.csv", workspace_root=ws, data_dir=data_dir)
    assert getattr(exc_info.value, "code", None) == "invalid_input"

    # R1-I2: Resolved data_dir (/private/tmp analog) vs ancestor-aliased run_staging_root and file_path (/tmp analog).
    real_base = tmp_path / "private_tmp"
    real_data = real_base / "quant-data"
    real_stage = real_data / "run-staging" / "run-42"
    real_stage.mkdir(parents=True)
    staged_csv = real_stage / "batch.csv"
    staged_csv.write_text("date,symbol,value\n2025-01-02,AAPL,2.0\n", encoding="utf-8")
    outside_dir = tmp_path / "outside_stage"
    outside_dir.mkdir()
    outside_csv = outside_dir / "leak.csv"
    outside_csv.write_text("date,symbol,value\n2025-01-02,AAPL,9.0\n", encoding="utf-8")

    alias_base = tmp_path / "tmp_alias"
    escape_link = real_stage / "escape_sub"
    if os.name == "nt":
        subprocess.run(["cmd", "/c", "mklink", "/J", str(alias_base), str(real_base)], check=True, capture_output=True)
        subprocess.run(["cmd", "/c", "mklink", "/J", str(escape_link), str(outside_dir)], check=True, capture_output=True)
    else:
        os.symlink(real_base, alias_base, target_is_directory=True)
        os.symlink(outside_dir, escape_link, target_is_directory=True)

    try:
        alias_stage = alias_base / "quant-data" / "run-staging" / "run-42"
        resolved_staged, is_staging_alias = snapshot_import.resolve_import_path(
            str(alias_stage / "batch.csv"),
            workspace_root=ws.resolve(),
            data_dir=real_data.resolve(),
            run_staging_root=alias_stage,
        )
        assert resolved_staged == staged_csv.resolve()
        assert is_staging_alias is True

        # Escaping symlink/junction inside staging MUST still be rejected!
        with pytest.raises(ContractError) as esc_err:
            snapshot_import.resolve_import_path(
                str(alias_stage / "escape_sub" / "leak.csv"),
                workspace_root=ws.resolve(),
                data_dir=real_data.resolve(),
                run_staging_root=alias_stage,
            )
        assert esc_err.value.code == "permission_denied"
    finally:
        for link in (escape_link, alias_base):
            if os.name == "nt" and link.exists():
                os.rmdir(link)
            elif link.is_symlink():
                link.unlink()


def test_notebook_blocks_pip3_and_python3_m_pip_in_service_and_kernel_startup() -> None:
    startup_path = Path(__file__).resolve().parents[3] / "modules" / "quant" / "native" / "kernel_startup.py"
    transformers: list = []
    fake_shell = SimpleNamespace(
        user_ns={},
        input_transformers_cleanup=transformers,
        set_custom_exc=lambda *args, **kwargs: None,
        display_formatter=SimpleNamespace(mimebundle_formatter=SimpleNamespace(for_type=lambda *a, **kw: None)),
    )
    ns: dict = {"get_ipython": lambda: fake_shell}
    exec(compile(startup_path.read_text(encoding="utf-8"), str(startup_path), "exec"), ns)
    refuse_pip = ns["_refuse_pip"]

    for line in (
        "!pip install numpy",
        "!pip3 install xgboost",
        "%pip3 install pandas",
        "%%pip3 install scipy",
        "!python3 -m pip install requests",
        "!python3.13 -m pip install catboost",
    ):
        assert blocked_install(line) is not None, f"notebook_service failed to block: {line}"
        transformed = refuse_pip([line + "\n"])
        assert len(transformed) == 1 and transformed[0].startswith("raise RuntimeError("), (
            f"kernel_startup failed to block: {line}"
        )


def test_posix_interrupt_event_defaults_to_process_group_sigint_and_protects_own_pgrp() -> None:
    pg_sent: list[tuple[int, int]] = []
    pid_sent: list[tuple[int, int]] = []
    ev = InterruptEvent(
        pid=12345,
        platform="darwin",
        killer=lambda pid, sig: pid_sent.append((pid, sig)),
        getpgid=lambda pid: pid + 100,
        getpgrp=lambda: 9999,
        group_killer=lambda pgid, sig: pg_sent.append((pgid, sig)),
    )
    ev.set()
    assert pg_sent == [(12445, signal.SIGINT)]
    assert pid_sent == []

    # R1-M5: If target shares our own process group (pgid == os.getpgrp()), NEVER call killpg (which would
    # SIGINT our own Quant backend process); fall back safely to per-PID kill.
    pg_sent.clear()
    pid_sent.clear()
    same_pg_ev = InterruptEvent(
        pid=12345,
        platform="darwin",
        killer=lambda pid, sig: pid_sent.append((pid, sig)),
        getpgid=lambda _pid: 9999,
        getpgrp=lambda: 9999,
        group_killer=lambda pgid, sig: pg_sent.append((pgid, sig)),
    )
    same_pg_ev.set()
    assert pg_sent == []
    assert pid_sent == [(12345, signal.SIGINT)]


def test_snapshot_import_does_not_alias_crypto_to_coin_and_supports_fx_and_cn(tmp_path: Path) -> None:
    """SnapshotImporter must NOT silently remap marketHint='CRYPTO' to barless CoinGecko 'COIN',
    while continuing to resolve FX and CN hints cleanly."""
    import asyncio

    from modules.market.backend.app import Market
    from modules.quant.backend.library_store import LibraryStore

    assert snapshot_import._normalize_market_hint("CRYPTO") == "CRYPTO"
    assert snapshot_import._normalize_market_hint("  FX ") == "FX"
    assert snapshot_import._normalize_market_hint("   ") is None

    async def scenario() -> None:
        market = Market(None, tmp_path / "mkt_imp", sources=[])
        try:
            fx_id = market.identity.upsert_listings(
                "FX",
                [{
                    "code": "EURUSD=X",
                    "name": "EUR/USD",
                    "assetClass": "fx",
                    "currency": "USD",
                    "calendarId": "24_7",
                    "listedFrom": "1577836800000000000",
                    "codeFrom": "1577836800000000000",
                }, {
                    "code": "CNY=X",
                    "name": "USD/CNY",
                    "assetClass": "fx",
                    "currency": "CNY",
                    "calendarId": "24_7",
                    "listedFrom": "1577836800000000000",
                    "codeFrom": "1577836800000000000",
                }],
                source="test",
            )
            eur_fx_id, cny_fx_id = fx_id[0], fx_id[1]
            cn_id = market.identity.upsert_listings(
                "CN",
                [{
                    "code": "600519.SH",
                    "name": "Moutai",
                    "assetClass": "equity",
                    "currency": "CNY",
                    "calendarId": "XSHG",
                    "listedFrom": "1577836800000000000",
                    "codeFrom": "1577836800000000000",
                }],
                source="test",
            )[0]

            seen_requests: list[dict] = []

            class _MarketBridgeCtx:
                async def call(self, action: str, payload: dict):
                    assert action == "market.instruments.get"
                    seen_requests.append(payload)
                    return await market.public.get(payload)

            lib_root = tmp_path / "quant" / "library"
            lib_store = LibraryStore(lib_root)
            try:
                fake_library = SimpleNamespace(ctx=_MarketBridgeCtx(), root=lib_root, store=lib_store)
                importer = snapshot_import.SnapshotImporter(fake_library)

                # FX hint resolves both direct (EURUSD=X) and canonicalized (USDCNY=X -> CNY=X) symbols cleanly
                matched_fx, amb_fx, unm_fx = await importer._resolve_symbols_pit(
                    {"2025-01-02": {"EURUSD=X", "USDCNY=X"}},
                    market_hint="FX",
                )
                assert amb_fx == []
                assert unm_fx == []
                assert {m["instrumentId"] for m in matched_fx} == {eur_fx_id, cny_fx_id}
                assert sorted(seen_requests[0]["symbols"]) == ["FX:EURUSD=X", "FX:USDCNY=X"]

                # CN hint resolves canonicalized 6-digit codes (600519 -> 600519.SH)
                matched_cn, amb_cn, unm_cn = await importer._resolve_symbols_pit(
                    {"2025-01-02": {"600519"}},
                    market_hint="CN",
                )
                assert amb_cn == []
                assert unm_cn == []
                assert [m["instrumentId"] for m in matched_cn] == [cn_id]
            finally:
                lib_store.close()
        finally:
            await market.close()

    asyncio.run(scenario())
