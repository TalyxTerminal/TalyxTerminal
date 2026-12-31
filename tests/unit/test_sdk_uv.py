"""The SDK's uv tool: environments are named by what they are made of, one with a holder is never pruned, and one deleted since is
prepared again."""
import asyncio
import json
import os
import shutil

from talyx_sdk.uv import Environments


def _completed(environments: Environments, lock: str) -> str:
    async def submit():
        environments.uv = None   # no real preparation: it fails at once, then the record is marked completed by hand
        state = environments.submit(python_version="3.13", requirements_lock=lock, verify_imports=["json"])
        await asyncio.gather(*environments.running.values(), return_exceptions=True)
        return state["preparationId"]
    identity = asyncio.run(submit())
    path = environments._record_path(identity)
    record = json.loads(path.read_text())
    record.update(state="completed", updatedAt=0)
    path.write_text(json.dumps(record))
    interpreter = environments.root / identity[4:24] / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    interpreter.parent.mkdir(parents=True)
    interpreter.touch()
    return identity


def test_the_same_lock_is_the_same_environment(tmp_path):
    environments = Environments(tmp_path)

    async def twice():
        environments.uv = None
        first = environments.submit(python_version="3.13", requirements_lock="a==1\n", verify_imports=["a"])
        await asyncio.gather(*environments.running.values(), return_exceptions=True)
        second = environments.submit(python_version="3.13", requirements_lock="a==1\n", verify_imports=["a"])
        return first, second
    first, second = asyncio.run(twice())
    assert first["preparationId"] == second["preparationId"] and second["duplicate"]
    assert environments.get(first["preparationId"])["state"] == "failed"   # no uv here: says so instead of hanging


def test_held_environments_survive_pruning(tmp_path):
    environments = Environments(tmp_path)
    kept, dropped = _completed(environments, "a==1\n"), _completed(environments, "b==1\n")
    environments.hold(kept, "quant:library-version:v1")
    assert environments.prune(min_age_days=0) == [dropped]
    assert environments.get(kept)["state"] == "completed"
    environments.release(kept, "quant:library-version:v1")
    assert environments.prune(min_age_days=0) == [kept]


def test_an_environment_deleted_since_it_was_made_is_prepared_again(tmp_path):
    environments = Environments(tmp_path)
    identity = _completed(environments, "a==1\n")
    shutil.rmtree(environments.root / identity[4:24])
    assert environments.get(identity)["state"] == "missing" and environments.get(identity)["interpreterPath"] is None

    async def again():
        environments.uv = None
        state = environments.submit(python_version="3.13", requirements_lock="a==1\n", verify_imports=["json"])
        await asyncio.gather(*environments.running.values(), return_exceptions=True)
        return state
    state = asyncio.run(again())
    assert state["duplicate"] and state["state"] in {"queued", "running"}
    assert environments.get(identity)["attempt"] == 2   # prepared again (no uv here, so this attempt fails at once)


def test_runtime_roots_preserves_posix_venv_symlink_and_environments_prefers_sibling_uv(tmp_path, monkeypatch):
    from pathlib import Path

    from talyx_sdk import uv as uv_mod

    # 1. Create a simulated POSIX venv where bin/python is a symlink (or file) pointing to base python,
    #    and verify runtime_roots keeps the venv root AND reads pyvenv.cfg home.
    base_dir = tmp_path / "base_python" / "bin"
    base_dir.mkdir(parents=True)
    base_python = base_dir / "python3.13"
    base_python.write_text("#!/bin/sh\n", encoding="utf-8")

    venv_dir = tmp_path / "my_venv"
    venv_bin = venv_dir / "bin"
    venv_bin.mkdir(parents=True)
    (venv_dir / "pyvenv.cfg").write_text(f"home = {base_dir}\n", encoding="utf-8")
    venv_python = venv_bin / "python"
    try:
        os.symlink(base_python, venv_python)
    except OSError:
        # Windows without developer-mode symlink privilege: simulate symlink dereference via Path.resolve.
        venv_python.write_text("stub", encoding="utf-8")
        orig_resolve = Path.resolve

        def fake_resolve(self, strict=False):
            if self == venv_python:
                return base_python.resolve()
            return orig_resolve(self, strict=strict)

        monkeypatch.setattr(Path, "resolve", fake_resolve)

    roots = uv_mod.runtime_roots(venv_python)
    assert roots == [str(venv_dir.resolve()), str(base_dir.resolve())]

    # 2. Environments.__init__ prefers sibling uv next to sys.executable over shutil.which("uv")
    fake_bin = tmp_path / "bundled_bin"
    fake_bin.mkdir()
    fake_py = fake_bin / ("python.exe" if os.name == "nt" else "python")
    fake_uv = fake_bin / ("uv.exe" if os.name == "nt" else "uv")
    fake_py.write_text("", encoding="utf-8")
    fake_uv.write_text("", encoding="utf-8")
    monkeypatch.setattr(uv_mod.sys, "executable", str(fake_py))
    monkeypatch.setattr(uv_mod.shutil, "which", lambda _name: "/usr/local/bin/other-uv")

    envs = Environments(tmp_path / "envs")
    assert envs.uv == str(fake_uv)
