"""Shared ZIP archive safety primitives used by module installation and configuration migration."""

from __future__ import annotations

import re
import stat
import sys
import zipfile
from pathlib import Path

from talyx_sdk.errors import ContractError
from talyx_sdk.i18n import t

WINDOWS_RESERVED_NAMES = frozenset({
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
})

_DRIVE_RE = re.compile(r"^[A-Za-z]:")
_WINDOWS_INVALID_CHARS = frozenset('<>:"|?*')


def is_zip_symlink(info: zipfile.ZipInfo) -> bool:
    """True when a ZIP entry encodes a Unix symbolic link mode."""
    mode = info.external_attr >> 16
    return stat.S_ISLNK(mode) or (mode & 0o170000) == 0o120000


def windows_filename_conflict(parts: list[str]) -> str | None:
    """Return 'reserved' or 'invalid' if any path segment cannot be materialized on Windows, else None."""
    for part in parts:
        if any(ch in _WINDOWS_INVALID_CHARS for ch in part) or part.endswith((" ", ".")):
            return "invalid"
        stem = part.split(".", 1)[0].rstrip(" .").upper()
        if stem in WINDOWS_RESERVED_NAMES:
            return "reserved"
    return None


def _validate_security_path(
    member: str,
    destination: Path,
    *,
    error_code: str = "invalid_input",
) -> tuple[list[str], str, Path]:
    """Enforce cross-platform security invariants (no traversal, absolute/drive paths, or null bytes)."""
    normalized = member.replace("\\", "/")
    if not normalized or normalized.startswith("/") or _DRIVE_RE.match(normalized):
        raise ContractError(error_code, t("The archive writes outside its folder: {member}", member=member))
    if "\x00" in normalized:
        raise ContractError(error_code, t("The archive contains an invalid filename: {member}", member=member))
    parts = [part for part in normalized.split("/") if part]
    if not parts:
        raise ContractError(error_code, t("The archive contains an empty path entry."))
    for part in parts:
        if part in (".", ".."):
            raise ContractError(error_code, t("The archive writes outside its folder: {member}", member=member))
    rel_posix = "/".join(parts)
    dest_resolved = destination.resolve()
    target = (dest_resolved / Path(*parts)).resolve()
    if not target.is_relative_to(dest_resolved):
        raise ContractError(error_code, t("The archive writes outside its folder: {member}", member=member))
    return parts, rel_posix, target


def validate_zip_member_path(
    member: str,
    destination: Path,
    *,
    error_code: str = "invalid_input",
    target_platform: str | None = None,
) -> tuple[str, Path]:
    """Validate a ZIP member path for security (all OSes) and target-OS filename compatibility (Windows rules on win32)."""
    parts, rel_posix, target = _validate_security_path(member, destination, error_code=error_code)
    effective_platform = sys.platform if target_platform is None else target_platform
    if effective_platform == "win32":
        conflict = windows_filename_conflict(parts)
        if conflict == "reserved":
            raise ContractError(
                error_code,
                t("The archive contains a reserved Windows filename: {member}", member=member),
            )
        if conflict == "invalid":
            raise ContractError(
                error_code,
                t("The archive contains an invalid filename: {member}", member=member),
            )
    return rel_posix, target


def scan_zip_entries(
    archive: zipfile.ZipFile,
    destination: Path,
    *,
    max_files: int,
    error_code: str = "invalid_input",
    too_many_files_message: str | None = None,
    target_platform: str | None = None,
    collect_os_conflicts: bool = False,
) -> list[tuple[zipfile.ZipInfo, str, Path]]:
    """Validate every entry in ``archive`` for count limit, symlinks, safe paths, OS compatibility, duplicates, and collisions."""
    infos = archive.infolist()
    if len(infos) > max_files:
        msg = too_many_files_message or t("The archive contains too many files (maximum {limit}).", limit=max_files)
        raise ContractError(error_code, msg)

    effective_platform = sys.platform if target_platform is None else target_platform
    seen_lower: dict[str, str] = {}
    validated: list[tuple[zipfile.ZipInfo, str, Path]] = []
    os_conflicts: list[str] = []

    for info in infos:
        if is_zip_symlink(info):
            raise ContractError(
                error_code,
                t("The archive contains a symbolic link, which is not allowed: {member}", member=info.filename),
            )
        raw_stripped = info.filename.replace("\\", "/").rstrip("/")
        if not raw_stripped:
            continue
        if collect_os_conflicts and effective_platform == "win32":
            parts, rel_posix, target = _validate_security_path(info.filename, destination, error_code=error_code)
            if windows_filename_conflict(parts) is not None:
                os_conflicts.append(rel_posix)
        else:
            rel_posix, target = validate_zip_member_path(
                info.filename,
                destination,
                error_code=error_code,
                target_platform=effective_platform,
            )
        lowered = rel_posix.lower()
        previous = seen_lower.get(lowered)
        if previous is not None:
            if previous == rel_posix:
                raise ContractError(
                    error_code,
                    t("The archive contains a duplicate path entry: {member}", member=info.filename),
                )
            raise ContractError(
                error_code,
                t(
                    "The archive contains paths that collide on case-insensitive filesystems: {member}",
                    member=info.filename,
                ),
            )
        seen_lower[lowered] = rel_posix
        validated.append((info, rel_posix, target))

    if os_conflicts:
        sample = ", ".join(os_conflicts[:5])
        raise ContractError(
            error_code,
            t(
                "The archive contains {count} filename(s) incompatible with Windows (for example: {samples}). "
                "Rename those files on the source machine and export again.",
                count=len(os_conflicts),
                samples=sample,
            ),
            {"incompatibleFiles": os_conflicts[:50], "totalIncompatible": len(os_conflicts)},
        )
    return validated
