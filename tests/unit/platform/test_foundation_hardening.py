"""Foundation hardening tests: keychain degradation & recovery (B-5),
cross-OS zip safety (M-P0-9), cross-volume & APFS case-aware swap (M-P1-21 #4), metadata filtering (#5),
Host asyncio loop (#3), and default_data_dir .app guard (P2 #9)."""

from __future__ import annotations

import asyncio
import errno
import hashlib
import json
import logging
import zipfile
from pathlib import Path

import pytest
from talyx_sdk.errors import ContractError

from host import files as host_files
from host import server as host_server
from host.app import Host, HostConfig
from host.migration.archive import PROFILE_NAME, build_archive_zip, inspect_and_stage_zip
from host.migration.swap import _build_swap_items, execute_atomic_swap, rollback_from_journal
from host.module_packages import extract_safe_zip, stage_to_two_layer
from host.proxy import PROXY_PASSWORD_SECRET
from host.secrets import CredentialSecrets, KeychainVaultSecrets, MemorySecrets
from host.zip_safety import scan_zip_entries, validate_zip_member_path
from tests.platform.harness import running
from tests.unit.platform.test_macos_secrets import _FakeSecurityKeychain

USER_CALLER = {"origin": "user", "module": None, "workspaceId": None}
AI_CALLER = {"origin": "ai", "module": None, "workspaceId": None}


def _make_secret_reader_module(root: Path) -> Path:
    """Create a tiny real test module that reads a secret during on_start and degrades gracefully."""
    mod_dir = root / "secmod"
    (mod_dir / "backend").mkdir(parents=True)
    (mod_dir / "public").mkdir(parents=True)
    manifest = {
        "manifestVersion": 5,
        "id": "secmod",
        "name": "Secret Reader",
        "version": "1.0.0",
        "entries": {"backend": "backend.entry"},
    }
    (mod_dir / "talyx.module.json").write_text(json.dumps(manifest), encoding="utf-8")
    (mod_dir / "backend" / "__init__.py").write_text("", encoding="utf-8")
    (mod_dir / "backend" / "entry.py").write_text(
        """from __future__ import annotations
import os
from talyx_sdk.declare import Model, Module
from talyx_sdk.errors import ContractError

module = Module("secmod")
STATE = {"secret": None, "error": None, "pid": os.getpid()}


class Empty(Model):
    pass


class StatusOut(Model):
    secret: str | None = None
    error: str | None = None
    pid: int


@module.on_start
async def _start(ctx):
    STATE["pid"] = os.getpid()
    try:
        STATE["secret"] = await ctx.platform.secret("api_key")
        STATE["error"] = None
    except ContractError as exc:
        STATE["secret"] = None
        STATE["error"] = exc.code


@module.action("status", effects=["read"])
async def status(_input: Empty, _call) -> StatusOut:
    "Return the last read secret status and PID."
    return STATE
""",
        encoding="utf-8",
    )
    import importlib.util
    import sys

    from talyx_sdk.contract import build

    mod_name = "secmod.backend.entry"
    sys.path.insert(0, str(root))
    prev = sys.modules.get(mod_name)
    try:
        spec = importlib.util.spec_from_file_location(mod_name, mod_dir / "backend" / "entry.py")
        assert spec and spec.loader
        loaded = importlib.util.module_from_spec(spec)
        sys.modules[mod_name] = loaded
        spec.loader.exec_module(loaded)
        contract = build(loaded.module)
    finally:
        if prev is None:
            sys.modules.pop(mod_name, None)
        else:
            sys.modules[mod_name] = prev
        sys.path.remove(str(root))
    (mod_dir / "public" / "contract.json").write_text(json.dumps(contract, indent=1), encoding="utf-8")
    return mod_dir


def test_keychain_degraded_startup_retry_and_reset_recovery(tmp_path: Path):
    """B-5 invariant: locked/corrupt secrets.enc never crashes Host, signals, notifications, or modules;
    platform.secrets.status & recover(retry/reset) enforce permissions and restore proxy + modules."""
    data_dir = tmp_path / "data"
    user_dir = tmp_path / "user"
    official_root = tmp_path / "modules"
    _make_secret_reader_module(official_root)

    kc = _FakeSecurityKeychain()
    vault_seed = KeychainVaultSecrets(data_dir, security_runner=kc)

    async def scenario():
        # 1. Seed a proxy password, notification channel, external signal channel, and module secret while unlocked.
        host_seed = Host(
            HostConfig(
                data_dir=data_dir,
                user_dir=user_dir,
                official_root=official_root,
                secrets_store=vault_seed,
                signal_port=0,
            )
        )
        await host_seed.start()
        try:
            await host_seed.configure_proxy({
                "mode": "custom",
                "protocol": "http",
                "host": "127.0.0.1",
                "port": 7890,
                "username": "alice",
                "password": "proxy-secret-password",
            })
            await host_seed.notifications.configure({
                "operation": "save",
                "channelId": None,
                "expectedRevision": None,
                "kind": "webhook",
                "name": "Ops Hook",
                "enabled": True,
                "settings": {},
                "credentials": {"webhook": "https://hooks.example.com/notify", "secret": "notif-secret-token"},
                "clearCredentials": [],
            })
            await host_seed.signals.configure({
                "operation": "create",
                "name": "Inbound Hook",
                "kind": "webhook",
                "enabled": True,
                "authMode": "header",
                "secret": "signal-webhook-secret",
            })
            host_seed.secrets.write("secmod", "api_key", "module-secret-999")
        finally:
            await host_seed.close()

        # 2. Lock keychain and start a fresh Host: startup MUST succeed in degraded mode.
        kc.locked = True
        vault_locked = KeychainVaultSecrets(data_dir, security_runner=kc)
        host = Host(
            HostConfig(
                data_dir=data_dir,
                user_dir=user_dir,
                official_root=official_root,
                secrets_store=vault_locked,
                signal_port=0,
            )
        )
        await host.start()
        try:
            # Verify contract permissions & effectBranches for secrets.status and secrets.recover.
            recover_decl = host.platform_contract["actions"]["secrets.recover"]
            assert recover_decl["callers"] == ["user"]
            assert recover_decl["effectBranches"]["path"] == "action"
            assert recover_decl["effectBranches"]["branches"]["retry"]["effects"] == ["read"]
            assert recover_decl["effectBranches"]["branches"]["reset"]["effects"] == ["delete"]
            with pytest.raises(ContractError) as denied:
                await host.internal.call(AI_CALLER, "platform.secrets.recover", {"action": "retry"})
            assert denied.value.code == "permission_denied"

            # Wait for secmod to become ready (gracefully degraded without crashing).
            proc = host.supervisor.processes["secmod"]
            await asyncio.wait_for(proc.ready_event.wait(), 15.0)
            degraded_mod = await host.internal.call(USER_CALLER, "secmod.status", {})
            assert degraded_mod["secret"] is None
            assert degraded_mod["error"] == "secret_store_failed"
            initial_pid = degraded_mod["pid"]

            # Notifications & signals channels remain queryable without crashing.
            notif_channels = await host.notifications.channels()
            assert len(notif_channels) == 1 and notif_channels[0]["configured"] is False
            sig_channels = await host.signals.channels()
            assert len(sig_channels) == 1 and sig_channels[0]["state"] == "error"

            # Status reports unhealthy with problem and canReset=True for KeychainVaultSecrets; retry while still locked stays unhealthy.
            st = await host.internal.call(USER_CALLER, "platform.secrets.status", {})
            assert st["healthy"] is False and st["problem"]["code"] == "secret_store_failed" and st["canReset"] is True
            still_locked = await host.internal.call(USER_CALLER, "platform.secrets.recover", {"action": "retry"})
            assert still_locked["healthy"] is False and still_locked["reloadedModules"] == []

            # 3. Unlock keychain and call recover(action="retry"): proxy password, signals, and secmod recover.
            kc.locked = False
            recovered = await host.internal.call(USER_CALLER, "platform.secrets.recover", {"action": "retry"})
            assert recovered["healthy"] is True and recovered["problem"] is None
            assert "secmod" in recovered["reloadedModules"]
            assert host._proxy_password == "proxy-secret-password"
            assert host.secrets.read("platform", PROXY_PASSWORD_SECRET) == "proxy-secret-password"

            proc2 = host.supervisor.processes["secmod"]
            await asyncio.wait_for(proc2.ready_event.wait(), 15.0)
            healthy_mod = await host.internal.call(USER_CALLER, "secmod.status", {})
            assert healthy_mod["secret"] == "module-secret-999"
            assert healthy_mod["error"] is None
            assert healthy_mod["pid"] != initial_pid

            st_ok = await host.internal.call(USER_CALLER, "platform.secrets.status", {})
            assert st_ok == {"healthy": True, "problem": None, "canReset": True}

            # 4. Tamper secrets.enc -> retry fails, then reset wipes old vault/keychain item and lets new secrets write.
            vault_locked.vault_path.write_bytes(b"TXSV\x01corrupted-ciphertext-bytes")
            retry_corrupt = await host.internal.call(USER_CALLER, "platform.secrets.recover", {"action": "retry"})
            assert retry_corrupt["healthy"] is False and retry_corrupt["problem"]["code"] == "secret_store_failed"

            reset_res = await host.internal.call(USER_CALLER, "platform.secrets.recover", {"action": "reset"})
            assert reset_res["healthy"] is True and reset_res["problem"] is None
            assert not vault_locked.vault_path.exists()
            assert vault_locked._master_key is None
            assert host._proxy_password is None
            assert any(
                argv[:2] == ["/usr/bin/security", "delete-generic-password"]
                for argv, _stdin in kc.calls
            )

            # Writing a brand-new secret immediately succeeds after reset.
            host.secrets.write("secmod", "api_key", "brand-new-secret-123")
            assert host.secrets.read("secmod", "api_key") == "brand-new-secret-123"
        finally:
            await host.close()

    asyncio.run(scenario())


def test_secrets_status_can_reset_false_for_non_resettable_store(tmp_path: Path):
    """Windows CredentialSecrets has can_reset=False; platform.secrets.status reports canReset=False and reset rejects."""
    assert CredentialSecrets.can_reset is False
    assert KeychainVaultSecrets.can_reset is True

    class _NonResettableStore(MemorySecrets):
        can_reset = False

    async def scenario():
        host = Host(
            HostConfig(
                data_dir=tmp_path / "data",
                user_dir=tmp_path / "user",
                official_root=tmp_path / "modules",
                secrets_store=_NonResettableStore(),
                signal_port=0,
            )
        )
        await host.start()
        try:
            st = await host.internal.call(USER_CALLER, "platform.secrets.status", {})
            assert st == {"healthy": True, "problem": None, "canReset": False}
            with pytest.raises(ContractError) as exc_info:
                await host.internal.call(USER_CALLER, "platform.secrets.recover", {"action": "reset"})
            assert exc_info.value.code == "unsupported"
        finally:
            await host.close()

    asyncio.run(scenario())


def test_zip_safety_mac_to_mac_allows_apfs_names_and_mac_to_win_lists_conflicts(tmp_path: Path):
    """M-P0-9: security anti-traversal is strict everywhere; Windows filename rules apply only on win32."""
    # 1. validate_zip_member_path allows Mac-valid names on darwin while rejecting traversal & null bytes everywhere.
    rel, _ = validate_zip_member_path("platform/workspaces-files/ws/report:2026.txt", tmp_path, target_platform="darwin")
    assert rel == "platform/workspaces-files/ws/report:2026.txt"
    rel2, _ = validate_zip_member_path("platform/workspaces-files/ws/CON.csv", tmp_path, target_platform="darwin")
    assert rel2 == "platform/workspaces-files/ws/CON.csv"
    rel3, _ = validate_zip_member_path("platform/workspaces-files/ws/draft.", tmp_path, target_platform="darwin")
    assert rel3 == "platform/workspaces-files/ws/draft."

    for bad in ("../escape.txt", "/abs/file.txt", "C:/drive/file.txt", "a/b\x00c.txt"):
        with pytest.raises(ContractError):
            validate_zip_member_path(bad, tmp_path, target_platform="darwin")

    # 2. Archive containing Mac-only filenames: Mac->Mac scan passes; Mac->Win preflight lists ALL conflicts clearly.
    mac_zip = tmp_path / "mac_backup.zip"
    entries = {
        "platform/workspaces-files/ws/report:2026.txt": b"r1",
        "platform/workspaces-files/ws/CON.csv": b"r2",
        "platform/workspaces-files/ws/notes ": b"r3",
    }
    manifest = {
        "schemaVersion": 1,
        "sourcePlatform": "darwin",
        "files": {k: hashlib.sha256(v).hexdigest() for k, v in entries.items()},
    }
    with zipfile.ZipFile(mac_zip, "w") as zf:
        for k, v in entries.items():
            zf.writestr(k, v)
        zf.writestr(PROFILE_NAME, json.dumps(manifest))

    with zipfile.ZipFile(mac_zip, "r") as zf:
        mac_scanned = scan_zip_entries(zf, tmp_path / "stage_mac", max_files=100, target_platform="darwin", collect_os_conflicts=True)
    assert len(mac_scanned) == 4

    with pytest.raises(ContractError) as win_exc:
        inspect_and_stage_zip(mac_zip, tmp_path / "stage_win", target_platform="win32")
    assert win_exc.value.code == "invalid_input"
    assert win_exc.value.details is not None
    assert set(win_exc.value.details["incompatibleFiles"]) == set(entries)
    assert "incompatible with Windows" in win_exc.value.message


def test_swap_cross_volume_exdev_backup_and_rollback_and_apfs_case_awareness(tmp_path: Path, monkeypatch):
    """M-P1-21 #4: cross-volume EXDEV is handled during backup AND rollback; APFS case sensitivity is respected."""
    from host.migration import swap as swap_mod

    data_dir = tmp_path / "data"
    user_dir = tmp_path / "user"
    (data_dir / "platform").mkdir(parents=True)
    (user_dir / "workspaces").mkdir(parents=True)
    (data_dir / "platform" / "settings.json").write_text('{"global":{"v":1},"workspaces":{}}', encoding="utf-8")

    stage_dir = tmp_path / "stage"
    (stage_dir / "platform").mkdir(parents=True)
    (stage_dir / "platform" / "settings.json").write_text('{"global":{"v":2},"workspaces":{}}', encoding="utf-8")

    # Simulate EXDEV on cross-dir renames (different parents) while allowing same-dir atomic rename of temp_sibling.
    real_rename = swap_mod.rename_with_retry

    def exdev_across_dirs(src: Path, dst: Path, **kwargs):
        if src.parent.resolve() != dst.parent.resolve():
            raise OSError(errno.EXDEV, "Cross-device link")
        return real_rename(src, dst, **kwargs)

    monkeypatch.setattr(swap_mod, "rename_with_retry", exdev_across_dirs)

    execute_atomic_swap(
        data_dir=data_dir,
        user_dir=user_dir,
        stage_dir=stage_dir,
        profile={"schemaVersion": 1, "platformFormatVersion": 2, "sourcePaths": {}, "modules": {}},
        module_specs={},
        backup_path=tmp_path / "backup.zip",
        skipped_modules=[],
    )
    assert json.loads((data_dir / "platform" / "settings.json").read_text(encoding="utf-8"))["global"]["v"] == 2

    # Rollback also succeeds cleanly under EXDEV!
    rollback_from_journal(data_dir / "platform" / ".migration-swap-journal.json")
    assert json.loads((data_dir / "platform" / "settings.json").read_text(encoding="utf-8"))["global"]["v"] == 1

    # APFS case-aware light-file cleanup:
    ws_dir = user_dir / "workspaces" / "ws1"
    ws_dir.mkdir(parents=True)
    (ws_dir / "RULES.md").write_text("old upper", encoding="utf-8")
    stage_case = tmp_path / "stage_case"
    (stage_case / "platform" / "workspaces-light" / "ws1").mkdir(parents=True)
    (stage_case / "platform" / "workspaces-light" / "ws1" / "rules.md").write_text("new lower", encoding="utf-8")
    profile_case = {
        "platformFormatVersion": 2,
        "includedPlatformExtras": [],
        "sourcePaths": {"ownWorkspaceFolders": {"w1": "ws1"}},
        "modules": {},
    }

    # Case-insensitive FS (default APFS/NTFS): must NOT queue a deletion of RULES.md that would clobber rules.md.
    monkeypatch.setattr(swap_mod, "_is_case_insensitive_fs", lambda _p: True)
    ci_items = _build_swap_items(
        data_dir=data_dir,
        user_dir=user_dir,
        stage_dir=stage_case,
        profile=profile_case,
        module_specs={},
        light_patterns=("*.md",),
    )
    ws_items_ci = [it for it in ci_items if it.target.parent == ws_dir]
    assert len(ws_items_ci) == 1 and ws_items_ci[0].staged is not None

    # Case-sensitive FS (APFS Case-Sensitive / Linux): MUST queue stale RULES.md for deletion alongside new rules.md.
    monkeypatch.setattr(swap_mod, "_is_case_insensitive_fs", lambda _p: False)
    cs_items = _build_swap_items(
        data_dir=data_dir,
        user_dir=user_dir,
        stage_dir=stage_case,
        profile=profile_case,
        module_specs={},
        light_patterns=("*.md",),
    )
    ws_items_cs = [it for it in cs_items if it.target.parent == ws_dir]
    assert len(ws_items_cs) == 2
    assert any(it.target.name == "rules.md" and it.staged is not None for it in ws_items_cs)
    assert any(it.target.name == "RULES.md" and it.staged is None for it in ws_items_cs)


def test_host_loop_asyncio_default_data_dir_app_guard_and_os_metadata_filtering(tmp_path: Path, monkeypatch):
    """M-P1-21 #3/#5 & P2 #9: Host uses loop='asyncio', default_data_dir avoids read-only .app,
    and OS metadata files are filtered across packaging, migration, and workspace preview."""
    # 1. Host uvicorn config forces loop="asyncio"
    opts = host_server.server_options(8000)
    assert opts["loop"] == "asyncio"

    # 2. default_data_dir redirects outside a macOS .app bundle
    monkeypatch.delenv("TALYX_DATA_DIR", raising=False)
    monkeypatch.setattr(host_files.sys, "platform", "darwin")
    assert host_files._is_inside_macos_app_bundle(Path("/Applications/TALYX.app/Contents/Resources/app")) is True
    assert host_files._is_inside_macos_app_bundle(Path("/Users/alice/dev/workspace")) is False
    monkeypatch.setattr(host_files, "_is_inside_macos_app_bundle", lambda _p: True)
    assert host_files.default_data_dir() == (Path.home() / "Library" / "Application Support" / "TALYX" / "Data").resolve()

    # 3. Module Finder ZIP with __MACOSX / .DS_Store / ._ files extracts cleanly without metadata noise
    finder_zip = tmp_path / "finder_mod.zip"
    manifest = {
        "manifestVersion": 5,
        "id": "clean_mod",
        "name": "Clean Mod",
        "version": "1.0.0",
        "entries": {"backend": "backend.entry"},
    }
    with zipfile.ZipFile(finder_zip, "w") as zf:
        zf.writestr("clean_mod/talyx.module.json", json.dumps(manifest))
        zf.writestr("clean_mod/.DS_Store", b"finder")
        zf.writestr("clean_mod/._talyx.module.json", b"appledouble")
        zf.writestr("__MACOSX/clean_mod/._talyx.module.json", b"appledouble")
        zf.writestr("clean_mod/Thumbs.db", b"thumbs")
    extracted = tmp_path / "extracted"
    extract_safe_zip(finder_zip, extracted)
    assert (extracted / "clean_mod" / "talyx.module.json").is_file()
    assert not (extracted / "__MACOSX").exists()
    assert not (extracted / "clean_mod" / ".DS_Store").exists()
    assert not (extracted / "clean_mod" / "._talyx.module.json").exists()
    assert not (extracted / "clean_mod" / "Thumbs.db").exists()

    staged = stage_to_two_layer(
        tmp_path / "installed_root",
        source_path=finder_zip,
        source_record=__import__("host.module_packages", fromlist=["SourceRecord"]).SourceRecord(sourceType="local"),
        source_display=str(finder_zip),
    )
    assert staged.manifest["id"] == "clean_mod"
    assert not (staged.module_dir / ".DS_Store").exists()

    # 4. build_archive_zip and Workspaces.folder_preview ignore OS metadata files
    arch_stage = tmp_path / "arch_stage"
    (arch_stage / "platform").mkdir(parents=True)
    (arch_stage / "platform" / "settings.json").write_text("{}", encoding="utf-8")
    (arch_stage / "platform" / ".DS_Store").write_bytes(b"junk")
    (arch_stage / "platform" / "._settings.json").write_bytes(b"junk")
    (arch_stage / "__MACOSX").mkdir()
    (arch_stage / "__MACOSX" / "ghost").write_bytes(b"junk")
    out_zip = tmp_path / "clean_profile.zip"
    build_archive_zip(arch_stage, {"platformFormatVersion": 2, "modules": {}, "includedPlatformExtras": []}, out_zip)
    with zipfile.ZipFile(out_zip, "r") as zf:
        names = set(zf.namelist())
    assert names == {"platform/settings.json", PROFILE_NAME}

    async def check_ws_preview():
        async with running(tmp_path / "ws_app", test_modules=()) as platform:
            ws_id = await platform.workspace()
            folder = Path((await platform.host.workspaces.folder(ws_id))["path"])
            (folder / ".DS_Store").write_bytes(b"finder")
            (folder / "._note.txt").write_bytes(b"appledouble")
            (folder / "Thumbs.db").write_bytes(b"explorer")
            assert await platform.host.workspaces.folder_preview(ws_id) == []
            (folder / "real.txt").write_text("hello", encoding="utf-8")
            assert await platform.host.workspaces.folder_preview(ws_id) == ["Workspace folder (1 file)"]

    asyncio.run(check_ws_preview())


def test_desktop_toast_failure_respects_in_app_notifications_setting(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
):
    """When OS desktop toast fails, Host only delivers an in-app banner if both the master
    inAppNotifications setting AND per-module setting allow it (never silently bypassing OFF)."""
    async def scenario():
        async with running(tmp_path / "toast_fallback_app", test_modules=()) as platform:
            host = platform.host
            ws_id = await platform.workspace()

            # Confirm default: inAppNotifications is False.
            assert host.should_show_in_app_banner(ws_id, "platform") is False

            class _FailingToasts:
                def __init__(self):
                    self.calls = 0

                async def show(self, title: str, message: str, *, activate=None, navigation=None, silent: bool = False):
                    self.calls += 1
                    raise ContractError("unavailable", "macOS notification permission denied")

            failing = _FailingToasts()
            host.toasts = failing

            queue: asyncio.Queue = asyncio.Queue()
            host.banner_listeners.add(queue)
            try:
                # 1. With inAppNotifications OFF (default): OS toast failure MUST NOT emit an in-app banner and re-raises.
                with pytest.raises(ContractError) as off_exc:
                    await host.toast(
                        {"origin": "user", "module": "platform", "workspaceId": ws_id},
                        {"title": "Order Alert", "message": "Target price reached"},
                    )
                assert off_exc.value.code == "unavailable"
                assert failing.calls == 1
                assert queue.empty()

                # 2. When inAppNotifications IS enabled (and module enabled) and OS toast fails:
                #    delivers exactly ONE in-app banner (no duplicate), logs warning, and returns normally.
                await host.settings.write("platform", "global", {"inAppNotifications": True})
                with caplog.at_level(logging.WARNING, logger="talyx.host"):
                    await host.toast(
                        {"origin": "user", "module": "platform", "workspaceId": ws_id},
                        {"title": "Enabled Alert", "message": "Single banner"},
                    )
                banner = queue.get_nowait()
                assert banner["title"] == "Enabled Alert"
                assert banner["workspaceId"] == ws_id
                assert queue.empty()
                assert any("delivered via in-app banner" in rec.message for rec in caplog.records)

                # 3. When master is ON but per-module inAppModules disables this module: no banner, re-raises.
                await host.settings.write("platform", "global", {"inAppModules": {"platform": False}})
                with pytest.raises(ContractError) as mod_off_exc:
                    await host.toast(
                        {"origin": "user", "module": "platform", "workspaceId": ws_id},
                        {"title": "Muted Module", "message": "Should raise"},
                    )
                assert mod_off_exc.value.code == "unavailable"
                assert queue.empty()
            finally:
                host.banner_listeners.discard(queue)

            # 4. With NO banner listeners connected, desktop toast failure re-raises even when inAppNotifications is ON.
            await host.settings.write("platform", "global", {"inAppModules": {"platform": True}})
            with pytest.raises(ContractError) as exc_info:
                await host.toast(
                    {"origin": "user", "module": "platform", "workspaceId": ws_id},
                    {"title": "No UI", "message": "Should raise"},
                )
            assert exc_info.value.code == "unavailable"

    asyncio.run(scenario())
