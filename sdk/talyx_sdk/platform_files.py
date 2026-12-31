"""Cross-platform filesystem helpers shared by the Host and modules (zero business logic)."""

from __future__ import annotations

import os
import stat
from pathlib import Path

_OS_METADATA_NAMES = frozenset({
    ".ds_store",
    "__macosx",
    "thumbs.db",
    "desktop.ini",
})
_REPARSE_POINT_ATTR = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x0400)


def is_os_metadata_name(name: str) -> bool:
    """Return True for OS-generated Finder/Explorer metadata entries (.DS_Store, ._*, __MACOSX, Thumbs.db, desktop.ini)."""
    if not name:
        return False
    return name.startswith("._") or name.casefold() in _OS_METADATA_NAMES


def _is_symlink_or_junction(path: Path) -> bool:
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return True
    attrs = getattr(st, "st_file_attributes", 0)
    return bool(attrs & _REPARSE_POINT_ATTR)


def resolve_within_root(root: Path, candidate: Path) -> Path:
    """Resolve ``candidate`` inside ``root`` while tolerating symlinked ancestors of ``root``.

    Resolves ``root`` first (so macOS aliases like ``/tmp -> /private/tmp`` and ``/var -> /private/var`` or a
    symlinked data directory do not cause false rejections), then validates every path segment inside ``root``
    against traversal and symbolic links/junctions before confirming the resolved path stays within ``root``.
    Raises ``PermissionError`` on any escape or unsafe link.
    """
    root_path = Path(root)
    cand_path = Path(candidate)
    try:
        root_real = root_path.resolve()
    except (OSError, RuntimeError) as exc:
        raise PermissionError(f"Cannot resolve root path: {root}") from exc

    rel: Path | None = None
    if ".." in cand_path.parts:
        raise PermissionError(f"Path traversal is not allowed: {candidate}")
    if not cand_path.is_absolute():
        if not root_path.is_absolute() and cand_path.is_relative_to(root_path):
            rel = cand_path.relative_to(root_path)
        else:
            rel = cand_path
    else:
        for base in (root_real, root_path, Path(os.path.abspath(root_path))):
            if base.is_absolute() and cand_path.is_relative_to(base):
                rel = cand_path.relative_to(base)
                break
        if rel is None:
            for anc in (*reversed(cand_path.parents), cand_path):
                try:
                    if anc.resolve() == root_real:
                        rel = cand_path.relative_to(anc)
                        break
                except (OSError, RuntimeError):
                    continue
        if rel is None:
            raise PermissionError(f"Path escapes root directory: {candidate}")

    if ".." in rel.parts:
        raise PermissionError(f"Path traversal is not allowed: {candidate}")

    cur = root_real
    for part in rel.parts:
        if part in ("", "."):
            continue
        cur = cur / part
        if _is_symlink_or_junction(cur):
            raise PermissionError(f"Symbolic link or junction inside root is not allowed: {candidate}")

    try:
        resolved = cur.resolve()
    except (OSError, RuntimeError) as exc:
        raise PermissionError(f"Cannot resolve path: {candidate}") from exc

    if not resolved.is_relative_to(root_real):
        raise PermissionError(f"Resolved path escapes root directory: {candidate}")
    return resolved
