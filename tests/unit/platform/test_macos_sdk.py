"""Unit and macOS-gated live tests for macOS SDK replacements: recycle, proxy/PAC, and network_changes."""

from __future__ import annotations

import contextlib
import ctypes
import http.client
import http.server
import inspect
import os
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from talyx_sdk import network, network_changes, platform_files, proxy_macos, recycle

# ── recycle.py ───────────────────────────────────────────────────────────────


def test_macos_recycle_declares_explicit_arm64_abi_and_forbids_applescript_or_permanent_delete():
    # Every objc_msgSend signature must explicitly specify non-variadic restype and argtypes for arm64 ABI.
    sigs = recycle._MACOS_MSGSEND_SIGNATURES
    assert sigs["ptr_0"] == (ctypes.c_void_p, (ctypes.c_void_p, ctypes.c_void_p))
    assert sigs["ptr_ptr_bool"] == (
        ctypes.c_void_p,
        (ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_bool),
    )
    assert sigs["bool_ptr_ptrp_ptrp"][0] is ctypes.c_bool
    assert len(sigs["bool_ptr_ptrp_ptrp"][1]) == 5

    src = inspect.getsource(recycle)
    assert "osascript" not in src.lower()
    assert "applescript" not in src.lower() or "never invokes applescript" in src.lower()
    assert "shutil.rmtree" not in src
    assert "os.unlink" not in src


def test_macos_recycle_verifies_identity_and_postconditions(tmp_path: Path):
    target = tmp_path / "workspace-folder"
    target.mkdir()
    (target / "note.txt").write_text("keep", encoding="utf-8")
    resolved = target.resolve()
    st = resolved.stat()
    identity = (st.st_dev, st.st_ino)

    # 1. Identity mismatch is refused before touching native runtime.
    called = False

    class _FailIfCalled:
        def trash_directory(self, _path: Path):
            nonlocal called
            called = True
            return True, True, None

    with pytest.raises(OSError, match="replaced"):
        recycle._recycle_directory_macos(resolved, expected_identity=(st.st_dev, st.st_ino + 999999), runtime=_FailIfCalled())
    assert called is False
    assert resolved.exists()

    # 2. Native failure surfaces NSError description and leaves directory untouched.
    class _ErrorRuntime:
        def trash_directory(self, _path: Path):
            return False, False, "Volume does not support Trash"

    with pytest.raises(OSError, match="Volume does not support Trash"):
        recycle._recycle_directory_macos(resolved, expected_identity=identity, runtime=_ErrorRuntime())
    assert resolved.exists()

    # 3. Success without resultingURL OR with original path still present fails verification (never falls back to delete).
    class _NoResultUrlRuntime:
        def trash_directory(self, _path: Path):
            return True, False, None

    with pytest.raises(OSError, match="did not confirm"):
        recycle._recycle_directory_macos(resolved, expected_identity=identity, runtime=_NoResultUrlRuntime())
    assert resolved.exists()

    class _DidNotMoveRuntime:
        def trash_directory(self, _path: Path):
            return True, True, None

    with pytest.raises(OSError, match="did not confirm"):
        recycle._recycle_directory_macos(resolved, expected_identity=identity, runtime=_DidNotMoveRuntime())
    assert resolved.exists()

    # 4. Real move (simulated by moving to a trash dir) succeeds cleanly.
    trash_dir = tmp_path / ".Trash"
    trash_dir.mkdir()

    class _WorkingRuntime:
        def trash_directory(self, path: Path):
            path.rename(trash_dir / path.name)
            return True, True, None

    recycle._recycle_directory_macos(resolved, expected_identity=identity, runtime=_WorkingRuntime())
    assert not resolved.exists()
    assert (trash_dir / "workspace-folder" / "note.txt").read_text(encoding="utf-8") == "keep"


def test_macos_recycle_allows_non_canonical_ancestor_and_rejects_symlink_leaf(tmp_path: Path, monkeypatch):
    # 1. Non-canonical ancestor (like macOS /var -> /private/var): leaf is a real dir, ancestor is a link/junction.
    real_root = tmp_path / "private_var"
    target = real_root / "workspace-folder"
    target.mkdir(parents=True)
    (target / "data.txt").write_text("ok", encoding="utf-8")

    alias_root = tmp_path / "var_alias"
    if os.name == "nt":
        subprocess.run(["cmd", "/c", "mklink", "/J", str(alias_root), str(real_root)], check=True, capture_output=True)
    else:
        os.symlink(real_root, alias_root, target_is_directory=True)

    alias_target = alias_root / "workspace-folder"
    canonical_target = target.resolve(strict=True)
    assert not alias_target.is_symlink()
    assert alias_target.resolve(strict=True) == canonical_target
    assert alias_target.resolve(strict=True) != alias_target

    st = target.stat()
    trash_dir = tmp_path / ".Trash"
    trash_dir.mkdir()
    received_paths: list[Path] = []

    class _WorkingRuntime:
        def trash_directory(self, path: Path):
            received_paths.append(path)
            path.rename(trash_dir / path.name)
            return True, True, None

    try:
        recycle._recycle_directory_macos(
            alias_target,
            expected_identity=(st.st_dev, st.st_ino),
            runtime=_WorkingRuntime(),
        )
        assert received_paths == [canonical_target]
        assert not target.exists()
        assert (trash_dir / "workspace-folder" / "data.txt").read_text(encoding="utf-8") == "ok"
    finally:
        if os.name == "nt" and alias_root.exists():
            os.rmdir(alias_root)
        elif alias_root.is_symlink():
            alias_root.unlink()

    # 2. Symlink leaf MUST be rejected before touching native runtime.
    leaf_dir = tmp_path / "real_leaf"
    leaf_dir.mkdir()
    called = False

    class _FailIfCalled:
        def trash_directory(self, _path: Path):
            nonlocal called
            called = True
            return True, True, None

    real_is_symlink = Path.is_symlink
    monkeypatch.setattr(Path, "is_symlink", lambda self: True if self == leaf_dir else real_is_symlink(self))
    with pytest.raises(OSError, match="symbolic link"):
        recycle._recycle_directory_macos(leaf_dir, runtime=_FailIfCalled())
    assert called is False
    assert leaf_dir.exists()


@pytest.mark.skipif(sys.platform != "darwin", reason="Live macOS NSFileManager Trash check")
def test_macos_recycle_live_trash_on_darwin(tmp_path: Path):
    folder = (tmp_path / "live-trash-check").resolve()
    folder.mkdir()
    (folder / "hello.txt").write_text("hi", encoding="utf-8")
    recycle.recycle_directory(folder)
    assert not folder.exists()


# ── proxy_macos.py & network.py ──────────────────────────────────────────────


def test_macos_manual_proxies_and_bypass_lists(monkeypatch):
    mac_values: dict = {}
    monkeypatch.setattr(network, "_windows_proxy_settings", lambda: {})
    monkeypatch.setattr(network, "_macos_proxy_settings", lambda: mac_values)
    monkeypatch.setattr(network.request, "getproxies_environment", lambda: {})

    # HTTP / HTTPS / SOCKS5 manual routes.
    mac_values.update(
        HTTPEnable=True,
        HTTPProxy="127.0.0.1",
        HTTPPort=7890,
        HTTPSEnable=True,
        HTTPSProxy="127.0.0.1",
        HTTPSPort=7891,
        SOCKSEnable=True,
        SOCKSProxy="::1",
        SOCKSPort=7892,
    )
    assert network.system_route("http://example.com/a").proxy == "http://127.0.0.1:7890"
    assert network.system_route("ws://example.com/a").proxy == "http://127.0.0.1:7890"
    assert network.system_route("https://example.com/a").proxy == "http://127.0.0.1:7891"
    assert network.system_route("wss://example.com/a").proxy == "http://127.0.0.1:7891"

    # When HTTP/HTTPS disabled, falls back to enabled SOCKS5 proxy with bracketed IPv6.
    mac_values["HTTPEnable"] = False
    mac_values["HTTPSEnable"] = False
    assert network.system_route("https://example.com/a").proxy == "socks5://[::1]:7892"

    # Bypass list supports macOS short CIDR (169.254/16), standard CIDR, leading dot, globs, and ExcludeSimpleHostnames.
    mac_values["ExceptionsList"] = ("*.local", "169.254/16", "10.0.0.0/8", ".corp.test", "[::1]", "bypass.test:8080")
    mac_values["ExcludeSimpleHostnames"] = True
    for bypassed in (
        "http://intranet/path",
        "https://printer.local/",
        "http://169.254.12.34/",
        "https://10.42.0.1/",
        "https://api.corp.test/",
        "https://corp.test/",
        "http://[::1]:8000/",
        "http://bypass.test:8080/",
    ):
        assert network.system_route(bypassed).proxy is None, f"Expected bypass for {bypassed}"
    assert network.system_route("https://public.example.com/").proxy == "socks5://[::1]:7892"

    # Fingerprint changes cleanly when macOS ExceptionsList changes and remains hashable.
    fp1 = network.proxy_fingerprint()
    assert hash(fp1) is not None
    mac_values["ExceptionsList"] = ("*.local",)
    fp2 = network.proxy_fingerprint()
    assert fp1 != fp2


def test_macos_cf_proxy_translation_and_invalid_pac_raises_unsupported(monkeypatch):
    # CF proxy dict translation
    assert proxy_macos.route_from_cf_proxies([{"kCFProxyTypeKey": "kCFProxyTypeNone"}], pac=True) == network.ProxyRoute(pac=True)
    assert proxy_macos.route_from_cf_proxies(
        [{"kCFProxyTypeKey": "kCFProxyTypeHTTP", "kCFProxyHostNameKey": "127.0.0.1", "kCFProxyPortNumberKey": 8080}],
        pac=True,
    ) == network.ProxyRoute("http://127.0.0.1:8080", pac=True)
    assert proxy_macos.route_from_cf_proxies(
        [{"kCFProxyTypeKey": "kCFProxyTypeHTTPS", "kCFProxyHostNameKey": "proxy.test", "kCFProxyPortNumberKey": 8443}],
        pac=True,
    ) == network.ProxyRoute("http://proxy.test:8443", pac=True)
    assert proxy_macos.route_from_cf_proxies(
        [{"kCFProxyTypeKey": "kCFProxyTypeSOCKS", "kCFProxyHostNameKey": "::1", "kCFProxyPortNumberKey": 1080}],
        pac=True,
    ) == network.ProxyRoute("socks5://[::1]:1080", pac=True)

    with pytest.raises(network.UnsupportedProxyScript):
        proxy_macos.route_from_cf_proxies([], pac=True)

    # M1: Boolean and malformed ports must never turn True into port 1 or raise raw ValueError/TypeError.
    malformed_entries = [
        {"kCFProxyTypeKey": "kCFProxyTypeHTTP", "kCFProxyHostNameKey": "127.0.0.1", "kCFProxyPortNumberKey": True},
        {"kCFProxyTypeKey": "kCFProxyTypeHTTPS", "kCFProxyHostNameKey": "127.0.0.1", "kCFProxyPortNumberKey": False},
        {"kCFProxyTypeKey": "kCFProxyTypeHTTP", "kCFProxyHostNameKey": "127.0.0.1", "kCFProxyPortNumberKey": "not-a-port"},
        {"kCFProxyTypeKey": "kCFProxyTypeSOCKS", "kCFProxyHostNameKey": "127.0.0.1", "kCFProxyPortNumberKey": 0},
        {"kCFProxyTypeKey": "kCFProxyTypeSOCKS", "kCFProxyHostNameKey": "127.0.0.1", "kCFProxyPortNumberKey": 70000},
    ]
    assert proxy_macos.route_from_cf_proxies(malformed_entries, pac=False) is None
    with pytest.raises(network.UnsupportedProxyScript):
        proxy_macos.route_from_cf_proxies(malformed_entries, pac=True)
    # Valid entry after malformed entries is still selected cleanly.
    assert proxy_macos.route_from_cf_proxies(
        [*malformed_entries, {"kCFProxyTypeKey": "kCFProxyTypeHTTP", "kCFProxyHostNameKey": "127.0.0.1", "kCFProxyPortNumberKey": 8888}],
        pac=True,
    ) == network.ProxyRoute("http://127.0.0.1:8888", pac=True)
    # normalize_macos_proxy_settings also ignores bool ports.
    normalized = proxy_macos.normalize_macos_proxy_settings({"HTTPPort": True, "HTTPSPort": 8443})
    assert "HTTPPort" not in normalized and normalized["HTTPSPort"] == 8443

    # M1: evaluate_pac_script releases cf_script and pops autorelease pool even if make_cf_url raises.
    released: list[int] = []
    pool_events: list[str] = []

    class _PartialBindings:
        _pac_lock = threading.Lock()

        @contextlib.contextmanager
        def _autorelease_pool(self):
            pool_events.append("push")
            try:
                yield
            finally:
                pool_events.append("pop")

        def make_cf_string(self, _text: str):
            return ctypes.c_void_p(0xCAFE)

        def make_cf_url(self, _url: str):
            raise network.NetworkConfigurationError("bad url")

        def CFRelease(self, ref):
            released.append(ref.value if isinstance(ref, ctypes.c_void_p) else int(ref))

    with pytest.raises(network.NetworkConfigurationError, match="bad url"):
        proxy_macos._MacOSProxyBindings.evaluate_pac_script(_PartialBindings(), "script", "bad://url")  # type: ignore[arg-type]
    assert released == [0xCAFE]
    assert pool_events == ["push", "pop"]

    # Script missing FindProxyForURL -> UnsupportedProxyScript
    with pytest.raises(network.UnsupportedProxyScript):
        proxy_macos.resolve_pac(None, "var x = 1;", "https://example.com/")

    # Unsupported URL scheme -> UnsupportedProxyScript
    with pytest.raises(network.UnsupportedProxyScript):
        proxy_macos.fetch_pac_script("ftp://example.com/proxy.pac")

    # Local HTTP server serving text/html for PAC -> UnsupportedProxyScript
    class _HtmlHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            body = b"<html><body>Not a PAC</body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _HtmlHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        port = server.server_address[1]
        with pytest.raises(network.UnsupportedProxyScript):
            proxy_macos.fetch_pac_script(f"http://127.0.0.1:{port}/proxy.pac")
    finally:
        server.shutdown()
        server.server_close()

    # Integration with network._os_system_route: PAC failure is recorded in network_changes.pac_failures.
    network_changes.pac_failures.clear()
    network._macos_pac_route.cache_clear()
    monkeypatch.setattr(network, "_windows_proxy_settings", lambda: {})
    monkeypatch.setattr(network.request, "getproxies_environment", lambda: {})
    monkeypatch.setattr(
        network,
        "_macos_proxy_settings",
        lambda: {"ProxyAutoConfigEnable": True, "ProxyAutoConfigJavaScript": "not valid pac"},
    )
    with pytest.raises(network.UnsupportedProxyScript):
        network.system_route("https://pac-broken.test/feed")
    assert "https://pac-broken.test/" in network_changes.pac_failures
    network_changes.pac_failures.clear()
    network._macos_pac_route.cache_clear()


def test_macos_short_cidr_parsing():
    assert proxy_macos.macos_bypass(urlsplit("http://169.254.1.2/"), ("169.254/16",)) is True
    assert proxy_macos.macos_bypass(urlsplit("http://169.255.1.2/"), ("169.254/16",)) is False
    assert proxy_macos.macos_bypass(urlsplit("http://10.1.2.3/"), ("10/8",)) is True


def test_macos_pac_does_not_double_fetch_unreachable_url_on_cfnetwork_fallback(monkeypatch):
    fetch_calls: list[str] = []
    unreachable_pac = "http://127.0.0.1:9/proxy.pac"

    def fake_fetch(url: str):
        fetch_calls.append(url)
        return None

    class _FakeCFBindings:
        def proxies_for_url(self, _url: str):
            return [
                {"kCFProxyTypeKey": "kCFProxyTypeAutoConfigurationURL", "kCFProxyAutoConfigurationURLKey": unreachable_pac},
                {"kCFProxyTypeKey": "kCFProxyTypeHTTP", "kCFProxyHostNameKey": "10.0.0.2", "kCFProxyPortNumberKey": 3128},
            ]

    monkeypatch.setattr(proxy_macos.sys, "platform", "darwin")
    monkeypatch.setattr(proxy_macos, "fetch_pac_script", fake_fetch)
    monkeypatch.setattr(proxy_macos, "_get_bindings", lambda: _FakeCFBindings())
    network._macos_pac_route.cache_clear()
    try:
        route = network._macos_pac_route(unreachable_pac, None, True, "https://example.com/", ("gen", 1))
        assert fetch_calls == [unreachable_pac]
        assert route == network.ProxyRoute("http://10.0.0.2:3128", pac=False)
    finally:
        network._macos_pac_route.cache_clear()


@pytest.mark.skipif(sys.platform != "darwin", reason="Live macOS SystemConfiguration/CFNetwork check")
def test_macos_proxy_and_pac_live_on_darwin():
    settings = proxy_macos.read_proxy_settings()
    assert isinstance(settings, dict)

    direct = proxy_macos.resolve_pac(
        None,
        'function FindProxyForURL(url, host) { return "DIRECT"; }',
        "https://example.com/",
    )
    assert direct == network.ProxyRoute(None, pac=True)

    proxied = proxy_macos.resolve_pac(
        None,
        'function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:7890"; }',
        "https://example.com/",
    )
    assert proxied == network.ProxyRoute("http://127.0.0.1:7890", pac=True)

    with pytest.raises(network.UnsupportedProxyScript):
        proxy_macos.resolve_pac(
            None,
            "function FindProxyForURL(url, host) { throw new Error('boom'); }",
            "https://example.com/",
        )


# ── network_changes.py ───────────────────────────────────────────────────────


def test_macos_network_changes_watcher_lifecycle_and_observation(monkeypatch):
    assert network_changes.MACOS_WATCHED_KEYS == (
        "State:/Network/Global/IPv4",
        "State:/Network/Global/IPv6",
        "State:/Network/Global/Proxies",
    )

    state = {"callback": None, "closed": False}

    class _StubWatcher:
        def __init__(self, on_change):
            state["callback"] = on_change

        def start(self) -> bool:
            return True

        def close(self) -> None:
            state["closed"] = True

    monkeypatch.setattr(network_changes.sys, "platform", "darwin")
    monkeypatch.setattr(network_changes, "_create_macos_watcher", _StubWatcher)

    changes = network_changes.NetworkChanges()
    try:
        assert changes.observation == "macos_scdynamicstore"
        assert changes.epoch == 0
        assert state["callback"] is not None
        state["callback"]()
        state["callback"]()
        assert changes.epoch == 2

        monkeypatch.setattr(network_changes, "_changes", changes)
        obs = network_changes.route_observation()
        assert obs == {"routeEpoch": 2, "routeObservation": "macos_scdynamicstore"}
    finally:
        changes.close()

    assert state["closed"] is True
    # Callbacks arriving after close do not advance epoch.
    state["callback"]()
    assert changes.epoch == 2


def test_macos_dynamic_store_watcher_refcount_safety_and_immediate_close_no_hang():
    """Verify CFRetain/CFRelease balance, zero use-after-free on CFRunLoopStop, and prompt join on immediate close."""
    ref_lock = threading.Lock()
    refcounts: dict[int, int] = {}
    next_id = 100
    uaf_errors: list[str] = []
    runloop_id = 9999
    entered_mode = threading.Event()
    stop_before_enter = threading.Event()

    def alloc() -> int:
        nonlocal next_id
        with ref_lock:
            next_id += 1
            refcounts[next_id] = 1
            return next_id

    def cf_retain(ref: int) -> int:
        with ref_lock:
            if ref == runloop_id and ref not in refcounts:
                refcounts[ref] = 1
            elif refcounts.get(ref, 0) <= 0:
                uaf_errors.append(f"CFRetain on freed ref {ref}")
            else:
                refcounts[ref] += 1
        return ref

    def cf_release(ref: int) -> None:
        with ref_lock:
            if refcounts.get(ref, 0) <= 0:
                uaf_errors.append(f"CFRelease underflow on ref {ref}")
            else:
                refcounts[ref] -= 1

    def cf_runloop_stop(ref: int) -> None:
        with ref_lock:
            if refcounts.get(ref, 0) <= 0:
                uaf_errors.append(f"CFRunLoopStop use-after-free on ref {ref}")
        stop_before_enter.set()

    def cf_runloop_run_in_mode(_mode, seconds: float, _ret_after: bool) -> int:
        entered_mode.set()
        # Simulate CFRunLoopRunInMode waking on slice timeout even if CFRunLoopStop arrived before entry.
        time.sleep(min(seconds, 0.05))
        return 0

    watcher = network_changes._MacOSDynamicStoreWatcher.__new__(network_changes._MacOSDynamicStoreWatcher)
    watcher._on_change = lambda: None
    watcher._keys = network_changes.MACOS_WATCHED_KEYS
    watcher._lock = threading.Lock()
    watcher._started = threading.Event()
    watcher._ok = False
    watcher._stop_requested = False
    watcher._runloop = None
    watcher._thread = None
    watcher._default_mode = 1
    watcher._array_callbacks_ptr = 2
    watcher._callback = lambda *_a: None
    watcher._CFRetain = cf_retain
    watcher._CFRelease = cf_release
    watcher._CFStringCreateWithCString = lambda *_a: alloc()
    watcher._CFArrayCreate = lambda *_a: alloc()
    watcher._CFRunLoopGetCurrent = lambda: runloop_id
    watcher._CFRunLoopAddSource = lambda *_a: None
    watcher._CFRunLoopRemoveSource = lambda *_a: None
    watcher._CFRunLoopRunInMode = cf_runloop_run_in_mode
    watcher._CFRunLoopStop = cf_runloop_stop
    watcher._SCDynamicStoreCreate = lambda *_a: alloc()
    watcher._SCDynamicStoreSetNotificationKeys = lambda *_a: True
    watcher._SCDynamicStoreCreateRunLoopSource = lambda *_a: alloc()

    t0 = time.monotonic()
    assert watcher.start(timeout=2.0) is True
    # Immediately close right after start() to exercise the startup/stop race.
    watcher.close()
    elapsed = time.monotonic() - t0
    assert elapsed < 1.5, f"watcher.close() hung ({elapsed:.2f}s)"
    assert watcher._thread is not None and not watcher._thread.is_alive()
    assert uaf_errors == []
    assert all(cnt == 0 for cnt in refcounts.values()), f"Leaked CF refs: {refcounts}"
    assert refcounts.get(runloop_id) == 0


@pytest.mark.skipif(sys.platform != "darwin", reason="Live macOS SCDynamicStore check")
def test_macos_network_changes_live_on_darwin():
    changes = network_changes.NetworkChanges()
    try:
        assert changes.observation == "macos_scdynamicstore"
        before = changes.epoch
        assert changes.bump() == before + 1
    finally:
        changes.close()


# ── Step 1 hardening: recycle_path/file, platform_files, TLS, and proxy_macos fixes ──


def test_recycle_path_and_file_support_files_and_folders_and_refuse_symlinks(tmp_path: Path, monkeypatch):
    # 1. macOS path passes accurate is_directory=False for regular files and is_directory=True for directories.
    file_target = tmp_path / "中文 notes.txt"
    file_target.write_text("hello", encoding="utf-8")
    dir_target = tmp_path / "目录 with spaces"
    dir_target.mkdir()
    (dir_target / "inner.txt").write_text("inside", encoding="utf-8")
    trash_dir = tmp_path / ".Trash"
    trash_dir.mkdir()
    seen: list[tuple[Path, bool]] = []

    class _PathRuntime:
        def trash_path(self, path: Path, *, is_directory: bool):
            seen.append((path, is_directory))
            path.rename(trash_dir / path.name)
            return True, True, None

    recycle._recycle_path_macos(file_target, allow_file=True, runtime=_PathRuntime())
    recycle._recycle_path_macos(dir_target, allow_file=False, runtime=_PathRuntime())
    assert seen == [(file_target.resolve(), False), (dir_target.resolve(), True)]
    assert not file_target.exists() and (trash_dir / "中文 notes.txt").is_file()
    assert not dir_target.exists() and (trash_dir / "目录 with spaces" / "inner.txt").is_file()

    # 2. recycle_directory refuses a regular file; recycle_file refuses a directory.
    f2 = tmp_path / "only_file.txt"
    f2.write_text("keep", encoding="utf-8")
    d2 = tmp_path / "only_dir"
    d2.mkdir()
    with pytest.raises(OSError, match="not a directory"):
        recycle.recycle_directory(f2)
    with pytest.raises(OSError, match="not a file"):
        recycle.recycle_file(d2)
    assert f2.is_file() and d2.is_dir()

    # 3. Symlink leaf (to file or dir) is refused BEFORE dereferencing and target stays untouched.
    real_file = tmp_path / "target_file.txt"
    real_file.write_text("precious", encoding="utf-8")
    real_is_symlink = Path.is_symlink
    monkeypatch.setattr(Path, "is_symlink", lambda self: True if self == real_file else real_is_symlink(self))
    with pytest.raises(OSError, match="symbolic link"):
        recycle.recycle_path(real_file)
    with pytest.raises(OSError, match="symbolic link"):
        recycle.recycle_file(real_file)
    assert real_file.read_text(encoding="utf-8") == "precious"


def test_platform_files_metadata_and_resolve_within_root(tmp_path: Path):
    for meta in (".DS_Store", ".ds_store", "._report.csv", "._", "__MACOSX", "Thumbs.db", "thumbs.db", "desktop.ini", "Desktop.ini"):
        assert platform_files.is_os_metadata_name(meta) is True
    for normal in ("", "data.csv", ".gitignore", ".env", "notes.md", "MACOSX", "_file.py"):
        assert platform_files.is_os_metadata_name(normal) is False

    # Simulate macOS /tmp -> /private/tmp ancestor alias using a junction on Windows or symlink on POSIX.
    real_root = tmp_path / "private_root"
    sub = real_root / "sub"
    sub.mkdir(parents=True)
    good_file = sub / "script.py"
    good_file.write_text("x = 1", encoding="utf-8")
    outside_dir = tmp_path / "outside"
    outside_dir.mkdir()
    outside_secret = outside_dir / "secret.txt"
    outside_secret.write_text("top-secret", encoding="utf-8")

    alias_root = tmp_path / "alias_root"
    escape_link = real_root / "escape_dir"
    if os.name == "nt":
        subprocess.run(["cmd", "/c", "mklink", "/J", str(alias_root), str(real_root)], check=True, capture_output=True)
        subprocess.run(["cmd", "/c", "mklink", "/J", str(escape_link), str(outside_dir)], check=True, capture_output=True)
    else:
        os.symlink(real_root, alias_root, target_is_directory=True)
        os.symlink(outside_dir, escape_link, target_is_directory=True)

    try:
        # Normal file accessed via symlinked ancestor root succeeds and resolves to canonical real path.
        resolved = platform_files.resolve_within_root(alias_root, alias_root / "sub" / "script.py")
        assert resolved == good_file.resolve()
        assert platform_files.resolve_within_root(alias_root, Path("sub/script.py")) == good_file.resolve()
        assert platform_files.resolve_within_root(alias_root, good_file.resolve()) == good_file.resolve()
        # R1-I2: Already-resolved root (e.g. /private/tmp/...) vs candidate using ancestor alias (/tmp/...).
        assert platform_files.resolve_within_root(real_root.resolve(), alias_root / "sub" / "script.py") == good_file.resolve()
        assert platform_files.resolve_within_root(real_root.resolve(), alias_root) == real_root.resolve()

        # Escaping junction/symlink inside root is rejected with PermissionError (for both alias and resolved root).
        with pytest.raises(PermissionError):
            platform_files.resolve_within_root(alias_root, alias_root / "escape_dir" / "secret.txt")
        with pytest.raises(PermissionError):
            platform_files.resolve_within_root(real_root.resolve(), alias_root / "escape_dir" / "secret.txt")
        # Direct traversal and outside path are rejected with PermissionError.
        with pytest.raises(PermissionError):
            platform_files.resolve_within_root(alias_root, alias_root / ".." / "outside" / "secret.txt")
        with pytest.raises(PermissionError):
            platform_files.resolve_within_root(real_root.resolve(), alias_root / ".." / "outside" / "secret.txt")
        with pytest.raises(PermissionError):
            platform_files.resolve_within_root(alias_root, outside_secret)
    finally:
        for link in (escape_link, alias_root):
            if os.name == "nt" and link.exists():
                os.rmdir(link)
            elif link.is_symlink():
                link.unlink()


def test_create_system_ssl_context_platform_matrix_and_session_injection(monkeypatch, tmp_path: Path):
    import asyncio

    import truststore

    monkeypatch.delenv("SSL_CERT_FILE", raising=False)
    real_platform = sys.platform
    orig_default = ssl.create_default_context

    def safe_default(*args, **kwargs):
        # When simulating win32 on macOS/Linux, stdlib ssl.create_default_context() inspects
        # sys.platform == "win32" and calls Windows-only _ssl.enum_certificates().
        cur = sys.platform
        if cur == "win32" and real_platform != "win32":
            sys.platform = real_platform
            try:
                return orig_default(*args, **kwargs)
            finally:
                sys.platform = cur
        return orig_default(*args, **kwargs)

    monkeypatch.setattr(network.ssl_module, "create_default_context", safe_default)

    # 1. macOS defaults to truststore.SSLContext
    monkeypatch.setattr(network.sys, "platform", "darwin")
    mac_ctx = network.create_system_ssl_context()
    assert isinstance(mac_ctx, truststore.SSLContext)

    # 2. Windows defaults to stdlib ssl.SSLContext (respecting pyproject.toml event-loop latency rule)
    monkeypatch.setattr(network.sys, "platform", "win32")
    win_default = network.create_system_ssl_context()
    assert isinstance(win_default, ssl.SSLContext)
    assert not isinstance(win_default, truststore.SSLContext)

    # 3. Windows opts in explicitly via use_truststore_on_windows=True
    win_trust = network.create_system_ssl_context(use_truststore_on_windows=True)
    assert isinstance(win_trust, truststore.SSLContext)

    # 4. Explicit cafile or SSL_CERT_FILE always takes precedence over truststore on darwin
    monkeypatch.setattr(network.sys, "platform", "darwin")
    seen_cafile: list[str | None] = []

    def spy_default(*, cafile=None, **kwargs):
        seen_cafile.append(cafile)
        return safe_default()

    monkeypatch.setattr(network.ssl_module, "create_default_context", spy_default)
    monkeypatch.setenv("SSL_CERT_FILE", str(tmp_path / "corp.pem"))
    env_ctx = network.create_system_ssl_context()
    assert not isinstance(env_ctx, truststore.SSLContext)
    assert seen_cafile == [str(tmp_path / "corp.pem")]

    monkeypatch.delenv("SSL_CERT_FILE", raising=False)
    explicit_ctx = network.create_system_ssl_context(cafile=str(tmp_path / "explicit.pem"))
    assert not isinstance(explicit_ctx, truststore.SSLContext)
    assert seen_cafile[-1] == str(tmp_path / "explicit.pem")

    # 5. system_client_session injects truststore on darwin when ssl is True, and leaves default on win32
    monkeypatch.setattr(network.ssl_module, "create_default_context", safe_default)

    async def check_sessions():
        monkeypatch.setattr(network.sys, "platform", "darwin")
        async with network.system_client_session() as s_mac:
            assert isinstance(s_mac.connector._ssl, truststore.SSLContext)
        async with network.system_client_session(ssl=None) as s_mac_none:
            assert isinstance(s_mac_none.connector._ssl, truststore.SSLContext)
        conn_none = network.SystemConnector(ssl=None)
        try:
            assert isinstance(conn_none._ssl, truststore.SSLContext)
        finally:
            await conn_none.close()
        async with network.system_client_session(ssl=False) as s_nossl:
            assert s_nossl.connector._ssl is False
        monkeypatch.setattr(network.sys, "platform", "win32")
        async with network.system_client_session() as s_win:
            assert s_win.connector._ssl is True
        async with network.system_client_session(ssl=None) as s_win_none:
            assert s_win_none.connector._ssl is True

    asyncio.run(check_sessions())


def test_macos_proxy_hardening_bypass_before_pac_port_scoped_pac_tls_and_cfurl(monkeypatch):
    # 1. macos_bypass runs BEFORE PAC evaluation so ExceptionsList/ExcludeSimpleHostnames skip PAC
    pac_evaluated: list[str] = []
    monkeypatch.setattr(network, "_windows_proxy_settings", lambda: {})
    monkeypatch.setattr(network.request, "getproxies_environment", lambda: {})
    monkeypatch.setattr(
        network,
        "_macos_proxy_settings",
        lambda: {
            "ProxyAutoConfigEnable": True,
            "ProxyAutoConfigJavaScript": "not even valid pac!",
            "ExceptionsList": ("*.corp.local", "10.0.0.0/8"),
            "ExcludeSimpleHostnames": True,
        },
    )
    monkeypatch.setattr(
        network,
        "_macos_pac_route",
        lambda *args: (pac_evaluated.append(args[3]), network.ProxyRoute("http://127.0.0.1:7890", pac=True))[1],
    )
    assert network.system_route("https://app.corp.local/api").proxy is None
    assert network.system_route("http://10.1.2.3/health").proxy is None
    assert network.system_route("http://intranet/path").proxy is None
    assert pac_evaluated == []
    assert network.system_route("https://public.example.com/").proxy == "http://127.0.0.1:7890"
    assert len(pac_evaluated) == 1

    # 2. Protocol-prefixed proxy keeps explicit port argument (and preserves port already in URL)
    assert proxy_macos._format_proxy_endpoint("http", "http://127.0.0.1", 7890) == "http://127.0.0.1:7890"
    assert proxy_macos._format_proxy_endpoint("http", "http://127.0.0.1:8888", 7890) == "http://127.0.0.1:8888"
    assert proxy_macos._format_proxy_endpoint("socks5", "socks5://[::1]", 1080) == "socks5://[::1]:1080"

    # 3. __SCOPED__ reading prefers primary_interface, falls back to active scoped interface, merges ExceptionsList
    scoped_raw = {
        "HTTPEnable": False,
        "ExceptionsList": ("*.local",),
        "ExcludeSimpleHostnames": True,
        "__SCOPED__": {
            "en0": {"HTTPEnable": True, "HTTPProxy": "127.0.0.1", "HTTPPort": 7890, "ExceptionsList": ("10/8",)},
            "utun3": {"HTTPEnable": True, "HTTPProxy": "127.0.0.1", "HTTPPort": 9999},
        },
    }
    norm_primary = proxy_macos.normalize_macos_proxy_settings(scoped_raw, primary_interface="utun3")
    assert norm_primary["HTTPPort"] == 9999
    assert norm_primary["ExceptionsList"] == ("*.local",)
    assert norm_primary["ExcludeSimpleHostnames"] is True
    assert hash(network._freeze_proxy_settings(norm_primary)) is not None

    norm_fallback = proxy_macos.normalize_macos_proxy_settings(scoped_raw)
    assert norm_fallback["HTTPPort"] == 7890
    assert norm_fallback["ExceptionsList"] == ("10/8", "*.local")

    # 4. fetch_pac_script fails closed (UnsupportedProxyScript) on TLS / HTTP protocol errors
    class _FailOpener:
        def __init__(self, exc):
            self.exc = exc

        def open(self, *_args, **_kwargs):
            raise self.exc

    for exc in (
        ssl.SSLCertVerificationError("bad cert"),
        urllib.error.URLError(ssl.SSLError("tls handshake failed")),
        http.client.BadStatusLine("garbage"),
        urllib.error.URLError(http.client.HTTPException("bad proto")),
    ):
        monkeypatch.setattr(proxy_macos.urllib.request, "build_opener", lambda *_a, _e=exc: _FailOpener(_e))
        with pytest.raises(network.UnsupportedProxyScript):
            proxy_macos.fetch_pac_script("https://proxy.example.com/proxy.pac")

    # 5. canonicalize_cf_url escapes spaces, Unicode, and IDNA hostnames for CFURLCreateWithString
    escaped = proxy_macos.canonicalize_cf_url("https://例え.jp/path with spaces/策略?q=黄金 5m#sec 1")
    assert "xn--r8jz45g.jp" in escaped
    assert " " not in escaped
    assert "%20" in escaped and "%E7%AD%96%E7%95%A5" in escaped
