"""macOS system proxy and PAC resolution via CoreFoundation, SystemConfiguration, and CFNetwork."""

from __future__ import annotations

import contextlib
import ctypes
import http.client
import ssl
import sys
import threading
import urllib.error
import urllib.request
from collections.abc import Callable, Collection, Sequence
from fnmatch import fnmatchcase
from ipaddress import ip_address, ip_network
from typing import Any
from urllib import parse

from .network import (
    NetworkConfigurationError,
    ProxyRoute,
    UnsupportedProxyScript,
    _proxy_url,
    create_system_ssl_context,
)

_COREFOUNDATION_LIB = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
_SYSTEMCONFIGURATION_LIB = "/System/Library/Frameworks/SystemConfiguration.framework/SystemConfiguration"
_CFNETWORK_LIB = "/System/Library/Frameworks/CFNetwork.framework/CFNetwork"
_OBJC_LIB = "/usr/lib/libobjc.A.dylib"

_K_CF_STRING_ENCODING_UTF8 = 0x08000100
_K_CF_NUMBER_SINT64_TYPE = 4
_K_CF_NUMBER_FLOAT64_TYPE = 6
_MAX_PAC_BYTES = 1_048_576
_PAC_FETCH_TIMEOUT_S = 5.0

_SC_PROXY_KEYS = (
    "HTTPEnable",
    "HTTPProxy",
    "HTTPPort",
    "HTTPSEnable",
    "HTTPSProxy",
    "HTTPSPort",
    "SOCKSEnable",
    "SOCKSProxy",
    "SOCKSPort",
    "ProxyAutoConfigEnable",
    "ProxyAutoConfigURLString",
    "ProxyAutoConfigJavaScript",
    "ProxyAutoDiscoveryEnable",
    "ExceptionsList",
    "ExcludeSimpleHostnames",
)

_CF_PROXY_TYPE_KEY = "kCFProxyTypeKey"
_CF_PROXY_HOST_KEY = "kCFProxyHostNameKey"
_CF_PROXY_PORT_KEY = "kCFProxyPortNumberKey"
_CF_PROXY_PAC_URL_KEY = "kCFProxyAutoConfigurationURLKey"
_CF_PROXY_PAC_JS_KEY = "kCFProxyAutoConfigurationJavaScriptKey"

_CF_PROXY_TYPE_NONE = "kCFProxyTypeNone"
_CF_PROXY_TYPE_HTTP = "kCFProxyTypeHTTP"
_CF_PROXY_TYPE_HTTPS = "kCFProxyTypeHTTPS"
_CF_PROXY_TYPE_SOCKS = "kCFProxyTypeSOCKS"
_CF_PROXY_TYPE_PAC_URL = "kCFProxyTypeAutoConfigurationURL"
_CF_PROXY_TYPE_PAC_JS = "kCFProxyTypeAutoConfigurationJavaScript"


class _MacOSProxyBindings:
    """Explicitly typed ctypes bindings to CoreFoundation, SystemConfiguration, and CFNetwork."""

    def __init__(self) -> None:
        self.cf = ctypes.CDLL(_COREFOUNDATION_LIB)
        self.sc = ctypes.CDLL(_SYSTEMCONFIGURATION_LIB)
        self.cfn = ctypes.CDLL(_CFNETWORK_LIB)
        self.objc = ctypes.CDLL(_OBJC_LIB)

        p = ctypes.c_void_p

        def bind(lib, name: str, restype, *argtypes):
            fn = getattr(lib, name)
            fn.argtypes = list(argtypes)
            fn.restype = restype
            return fn

        self.objc_autoreleasePoolPush = bind(self.objc, "objc_autoreleasePoolPush", p)
        self.objc_autoreleasePoolPop = bind(self.objc, "objc_autoreleasePoolPop", None, p)

        self.CFRelease = bind(self.cf, "CFRelease", None, p)
        self.CFGetTypeID = bind(self.cf, "CFGetTypeID", ctypes.c_ulong, p)
        self.CFStringGetTypeID = bind(self.cf, "CFStringGetTypeID", ctypes.c_ulong)
        self.CFNumberGetTypeID = bind(self.cf, "CFNumberGetTypeID", ctypes.c_ulong)
        self.CFBooleanGetTypeID = bind(self.cf, "CFBooleanGetTypeID", ctypes.c_ulong)
        self.CFArrayGetTypeID = bind(self.cf, "CFArrayGetTypeID", ctypes.c_ulong)
        self.CFDictionaryGetTypeID = bind(self.cf, "CFDictionaryGetTypeID", ctypes.c_ulong)
        self.CFURLGetTypeID = bind(self.cf, "CFURLGetTypeID", ctypes.c_ulong)

        self.CFStringCreateWithCString = bind(
            self.cf, "CFStringCreateWithCString", p, p, ctypes.c_char_p, ctypes.c_uint32
        )
        self.CFStringGetLength = bind(self.cf, "CFStringGetLength", ctypes.c_long, p)
        self.CFStringGetMaximumSizeForEncoding = bind(
            self.cf, "CFStringGetMaximumSizeForEncoding", ctypes.c_long, ctypes.c_long, ctypes.c_uint32
        )
        self.CFStringGetCString = bind(
            self.cf, "CFStringGetCString", ctypes.c_bool, p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32
        )
        self.CFBooleanGetValue = bind(self.cf, "CFBooleanGetValue", ctypes.c_bool, p)
        self.CFNumberIsFloatType = bind(self.cf, "CFNumberIsFloatType", ctypes.c_bool, p)
        self.CFNumberGetValue = bind(self.cf, "CFNumberGetValue", ctypes.c_bool, p, ctypes.c_long, p)
        self.CFArrayGetCount = bind(self.cf, "CFArrayGetCount", ctypes.c_long, p)
        self.CFArrayGetValueAtIndex = bind(self.cf, "CFArrayGetValueAtIndex", p, p, ctypes.c_long)
        self.CFDictionaryGetCount = bind(self.cf, "CFDictionaryGetCount", ctypes.c_long, p)
        self.CFDictionaryGetKeysAndValues = bind(
            self.cf, "CFDictionaryGetKeysAndValues", None, p, ctypes.POINTER(p), ctypes.POINTER(p)
        )
        self.CFURLCreateWithString = bind(self.cf, "CFURLCreateWithString", p, p, p, p)
        self.CFURLGetString = bind(self.cf, "CFURLGetString", p, p)
        self.CFErrorCopyDescription = bind(self.cf, "CFErrorCopyDescription", p, p)

        self.SCDynamicStoreCopyProxies = bind(self.sc, "SCDynamicStoreCopyProxies", p, p)
        self.SCDynamicStoreCopyValue = bind(self.sc, "SCDynamicStoreCopyValue", p, p, p)
        self.CFNetworkCopyProxiesForURL = bind(self.cfn, "CFNetworkCopyProxiesForURL", p, p, p)
        self.CFNetworkCopyProxiesForAutoConfigurationScript = bind(
            self.cfn,
            "CFNetworkCopyProxiesForAutoConfigurationScript",
            p,
            p,
            p,
            ctypes.POINTER(p),
        )

        self._tid_string = self.CFStringGetTypeID()
        self._tid_number = self.CFNumberGetTypeID()
        self._tid_boolean = self.CFBooleanGetTypeID()
        self._tid_array = self.CFArrayGetTypeID()
        self._tid_dict = self.CFDictionaryGetTypeID()
        self._tid_url = self.CFURLGetTypeID()
        self._pac_lock = threading.Lock()

        def cfn_string_const(export_name: str) -> str:
            ref = ctypes.c_void_p.in_dll(self.cfn, export_name).value
            if not ref:
                raise NetworkConfigurationError(f"Missing CFNetwork constant {export_name}")
            return self.cf_string_to_str(ref)

        self._cf_key_map = {
            cfn_string_const("kCFProxyTypeKey"): _CF_PROXY_TYPE_KEY,
            cfn_string_const("kCFProxyHostNameKey"): _CF_PROXY_HOST_KEY,
            cfn_string_const("kCFProxyPortNumberKey"): _CF_PROXY_PORT_KEY,
            cfn_string_const("kCFProxyAutoConfigurationURLKey"): _CF_PROXY_PAC_URL_KEY,
            cfn_string_const("kCFProxyAutoConfigurationJavaScriptKey"): _CF_PROXY_PAC_JS_KEY,
        }
        self._cf_type_map = {
            cfn_string_const("kCFProxyTypeNone"): _CF_PROXY_TYPE_NONE,
            cfn_string_const("kCFProxyTypeHTTP"): _CF_PROXY_TYPE_HTTP,
            cfn_string_const("kCFProxyTypeHTTPS"): _CF_PROXY_TYPE_HTTPS,
            cfn_string_const("kCFProxyTypeSOCKS"): _CF_PROXY_TYPE_SOCKS,
            cfn_string_const("kCFProxyTypeAutoConfigurationURL"): _CF_PROXY_TYPE_PAC_URL,
            cfn_string_const("kCFProxyTypeAutoConfigurationJavaScript"): _CF_PROXY_TYPE_PAC_JS,
        }

    def _normalize_cf_proxy_entries(self, entries: Sequence[Any]) -> list[dict[str, Any]]:
        normalized: list[dict[str, Any]] = []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            remapped: dict[str, Any] = {str(self._cf_key_map.get(k, k)): v for k, v in entry.items()}
            if _CF_PROXY_TYPE_KEY in remapped and isinstance(remapped[_CF_PROXY_TYPE_KEY], str):
                remapped[_CF_PROXY_TYPE_KEY] = self._cf_type_map.get(
                    remapped[_CF_PROXY_TYPE_KEY], remapped[_CF_PROXY_TYPE_KEY]
                )
            normalized.append(remapped)
        return normalized

    @contextlib.contextmanager
    def _autorelease_pool(self):
        pool = self.objc_autoreleasePoolPush()
        try:
            yield
        finally:
            self.objc_autoreleasePoolPop(pool)

    def make_cf_string(self, text: str) -> ctypes.c_void_p:
        ref = self.CFStringCreateWithCString(None, text.encode("utf-8"), _K_CF_STRING_ENCODING_UTF8)
        if not ref:
            raise NetworkConfigurationError("Could not allocate CoreFoundation string")
        return ctypes.c_void_p(ref)

    def make_cf_url(self, url: str) -> ctypes.c_void_p:
        cf_str = self.make_cf_string(canonicalize_cf_url(url))
        try:
            ref = self.CFURLCreateWithString(None, cf_str, None)
            if not ref:
                raise NetworkConfigurationError("Could not allocate CoreFoundation URL")
            return ctypes.c_void_p(ref)
        finally:
            self.CFRelease(cf_str)

    def cf_string_to_str(self, ref: int | ctypes.c_void_p) -> str:
        length = self.CFStringGetLength(ref)
        buf_size = max(1, self.CFStringGetMaximumSizeForEncoding(length, _K_CF_STRING_ENCODING_UTF8) + 1)
        buf = ctypes.create_string_buffer(buf_size)
        if not self.CFStringGetCString(ref, buf, buf_size, _K_CF_STRING_ENCODING_UTF8):
            raise NetworkConfigurationError("Could not decode CoreFoundation string")
        return buf.value.decode("utf-8")

    def cf_to_python(self, ref: int | ctypes.c_void_p | None) -> Any:
        if not ref:
            return None
        tid = self.CFGetTypeID(ref)
        if tid == self._tid_string:
            return self.cf_string_to_str(ref)
        if tid == self._tid_boolean:
            return bool(self.CFBooleanGetValue(ref))
        if tid == self._tid_number:
            if self.CFNumberIsFloatType(ref):
                out_f = ctypes.c_double()
                if self.CFNumberGetValue(ref, _K_CF_NUMBER_FLOAT64_TYPE, ctypes.byref(out_f)):
                    return float(out_f.value)
            out_i = ctypes.c_int64()
            if self.CFNumberGetValue(ref, _K_CF_NUMBER_SINT64_TYPE, ctypes.byref(out_i)):
                return int(out_i.value)
            return None
        if tid == self._tid_url:
            url_str_ref = self.CFURLGetString(ref)
            return self.cf_string_to_str(url_str_ref) if url_str_ref else None
        if tid == self._tid_array:
            count = self.CFArrayGetCount(ref)
            return [self.cf_to_python(self.CFArrayGetValueAtIndex(ref, idx)) for idx in range(count)]
        if tid == self._tid_dict:
            count = self.CFDictionaryGetCount(ref)
            if count <= 0:
                return {}
            keys = (ctypes.c_void_p * count)()
            vals = (ctypes.c_void_p * count)()
            self.CFDictionaryGetKeysAndValues(ref, keys, vals)
            out: dict[Any, Any] = {}
            for idx in range(count):
                k = self.cf_to_python(keys[idx])
                if k is not None:
                    out[k] = self.cf_to_python(vals[idx])
            return out
        return None

    def copy_proxies(self) -> dict[str, Any]:
        with self._autorelease_pool():
            raw = self.SCDynamicStoreCopyProxies(None)
            if not raw:
                return {}
            try:
                converted = self.cf_to_python(raw)
                return converted if isinstance(converted, dict) else {}
            finally:
                self.CFRelease(raw)

    def copy_primary_interface(self) -> str | None:
        with self._autorelease_pool():
            for key_name in ("State:/Network/Global/IPv4", "State:/Network/Global/IPv6"):
                cf_key = self.make_cf_string(key_name)
                raw = None
                try:
                    raw = self.SCDynamicStoreCopyValue(None, cf_key)
                    if not raw:
                        continue
                    converted = self.cf_to_python(raw)
                    if isinstance(converted, dict):
                        iface = converted.get("PrimaryInterface")
                        if isinstance(iface, str) and iface.strip():
                            return iface.strip()
                finally:
                    if raw:
                        self.CFRelease(raw)
                    self.CFRelease(cf_key)
            return None

    def proxies_for_url(self, url: str) -> list[dict[str, Any]]:
        with self._autorelease_pool():
            cf_url = self.make_cf_url(url)
            cf_settings = None
            cf_array = None
            try:
                cf_settings = self.SCDynamicStoreCopyProxies(None)
                if not cf_settings:
                    return []
                cf_array = self.CFNetworkCopyProxiesForURL(cf_url, cf_settings)
                if not cf_array:
                    return []
                converted = self.cf_to_python(cf_array)
                if not isinstance(converted, list):
                    return []
                return self._normalize_cf_proxy_entries(converted)
            finally:
                if cf_array:
                    self.CFRelease(cf_array)
                if cf_settings:
                    self.CFRelease(cf_settings)
                self.CFRelease(cf_url)

    def evaluate_pac_script(self, script: str, target_url: str) -> list[dict[str, Any]]:
        with self._pac_lock, self._autorelease_pool():
            cf_script = self.make_cf_string(script)
            cf_url = None
            err_ref = ctypes.c_void_p()
            cf_array = None
            try:
                cf_url = self.make_cf_url(target_url)
                cf_array = self.CFNetworkCopyProxiesForAutoConfigurationScript(
                    cf_script, cf_url, ctypes.byref(err_ref)
                )
                if err_ref.value or not cf_array:
                    detail = "CFNetwork failed to evaluate PAC script"
                    if err_ref.value:
                        desc_ref = self.CFErrorCopyDescription(err_ref)
                        if desc_ref:
                            try:
                                detail = self.cf_string_to_str(desc_ref)
                            finally:
                                self.CFRelease(desc_ref)
                    raise UnsupportedProxyScript(detail)
                converted = self.cf_to_python(cf_array)
                if not isinstance(converted, list) or not converted:
                    raise UnsupportedProxyScript("CFNetwork PAC evaluation returned no proxy entries")
                return self._normalize_cf_proxy_entries(converted)
            finally:
                if cf_array:
                    self.CFRelease(cf_array)
                if err_ref.value:
                    self.CFRelease(err_ref)
                if cf_url:
                    self.CFRelease(cf_url)
                self.CFRelease(cf_script)


_bindings_lock = threading.Lock()
_bindings: _MacOSProxyBindings | None = None


def _get_bindings() -> _MacOSProxyBindings:
    global _bindings
    with _bindings_lock:
        if _bindings is None:
            _bindings = _MacOSProxyBindings()
        return _bindings


def canonicalize_cf_url(url: str) -> str:
    """Percent-encode non-ASCII and RFC 3986 unsafe characters so ``CFURLCreateWithString`` accepts the URL."""
    parts = parse.urlsplit(url)
    netloc = parts.netloc
    if parts.hostname:
        raw_host = parts.hostname
        try:
            ascii_host = raw_host.encode("idna").decode("ascii")
        except UnicodeError:
            ascii_host = raw_host
        if ":" in ascii_host and not ascii_host.startswith("["):
            ascii_host = f"[{ascii_host}]"
        user_prefix = ""
        if parts.username is not None:
            user = parse.quote(parts.username, safe="")
            if parts.password is not None:
                pwd = parse.quote(parts.password, safe="")
                user_prefix = f"{user}:{pwd}@"
            else:
                user_prefix = f"{user}@"
        port_suffix = f":{parts.port}" if parts.port is not None else ""
        netloc = f"{user_prefix}{ascii_host}{port_suffix}"
    path = parse.quote(parts.path, safe="/:@!$&'()*+,;=-._~%")
    query = parse.quote(parts.query, safe="/?:@!$&'()*+,;=-._~%")
    fragment = parse.quote(parts.fragment, safe="/?:@!$&'()*+,;=-._~%")
    return parse.urlunsplit((parts.scheme, netloc, path, query, fragment))


def _normalize_single_proxy_dict(raw: dict[str, Any]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key in _SC_PROXY_KEYS:
        if key not in raw or raw[key] is None:
            continue
        val = raw[key]
        if key == "ExceptionsList":
            if isinstance(val, (list, tuple)):
                cleaned = tuple(str(item).strip() for item in val if isinstance(item, str) and item.strip())
                if cleaned:
                    result[key] = cleaned
        elif key.endswith("Enable") or key == "ExcludeSimpleHostnames":
            result[key] = bool(val)
        elif key.endswith("Port"):
            if isinstance(val, bool):
                continue
            try:
                result[key] = int(val)
            except (TypeError, ValueError):
                continue
        else:
            text = str(val).strip()
            if text:
                result[key] = text
    return result


def _has_active_proxy(settings: dict[str, Any]) -> bool:
    return bool(
        (
            settings.get("ProxyAutoConfigEnable")
            and (settings.get("ProxyAutoConfigURLString") or settings.get("ProxyAutoConfigJavaScript"))
        )
        or settings.get("ProxyAutoDiscoveryEnable")
        or (settings.get("HTTPEnable") and settings.get("HTTPProxy"))
        or (settings.get("HTTPSEnable") and settings.get("HTTPSProxy"))
        or (settings.get("SOCKSEnable") and settings.get("SOCKSProxy"))
    )


def normalize_macos_proxy_settings(
    raw: dict[str, Any],
    *,
    primary_interface: str | None = None,
) -> dict[str, Any]:
    """Extract and normalize hashable SystemConfiguration proxy settings, including ``__SCOPED__`` interfaces."""
    result = _normalize_single_proxy_dict(raw)
    scoped = raw.get("__SCOPED__")
    if not _has_active_proxy(result) and isinstance(scoped, dict):
        ordered_ifaces: list[str] = []
        if primary_interface and primary_interface in scoped:
            ordered_ifaces.append(primary_interface)
        ordered_ifaces.extend(name for name in sorted(scoped) if name not in ordered_ifaces)
        for iface in ordered_ifaces:
            entry = scoped.get(iface)
            if not isinstance(entry, dict):
                continue
            candidate = _normalize_single_proxy_dict(entry)
            if not _has_active_proxy(candidate):
                continue
            merged = dict(candidate)
            top_exc = result.get("ExceptionsList") or ()
            scoped_exc = candidate.get("ExceptionsList") or ()
            combined_exc = tuple(dict.fromkeys((*scoped_exc, *top_exc)))
            if combined_exc:
                merged["ExceptionsList"] = combined_exc
            if "ExcludeSimpleHostnames" not in merged and "ExcludeSimpleHostnames" in result:
                merged["ExcludeSimpleHostnames"] = result["ExcludeSimpleHostnames"]
            return merged
    return result


def read_proxy_settings() -> dict[str, Any]:
    """Read current macOS proxy settings via ``SCDynamicStoreCopyProxies`` (including ``__SCOPED__``)."""
    if sys.platform != "darwin":
        return {}
    try:
        bindings = _get_bindings()
        raw = bindings.copy_proxies()
        primary = bindings.copy_primary_interface() if isinstance(raw.get("__SCOPED__"), dict) else None
        return normalize_macos_proxy_settings(raw, primary_interface=primary)
    except OSError as exc:
        raise NetworkConfigurationError("Cannot read macOS system proxy settings") from exc


def parse_macos_cidr(pattern: str):
    """Parse standard IPv4/IPv6 CIDR or macOS short IPv4 CIDR notation (such as ``169.254/16``)."""
    text = pattern.strip().strip("[]")
    if "/" not in text:
        return None
    try:
        return ip_network(text, strict=False)
    except ValueError:
        pass
    addr_part, _, prefix_part = text.partition("/")
    if ":" in addr_part or not prefix_part.isdigit():
        return None
    octets = addr_part.split(".")
    if not (1 <= len(octets) <= 3) or not all(part.isdigit() and 0 <= int(part) <= 255 for part in octets):
        return None
    padded = ".".join(octets + ["0"] * (4 - len(octets)))
    try:
        return ip_network(f"{padded}/{prefix_part}", strict=False)
    except ValueError:
        return None


def macos_bypass(
    target: parse.SplitResult,
    exceptions: Sequence[str],
    exclude_simple: bool = False,
) -> bool:
    """Return True if ``target`` matches macOS ``ExceptionsList`` or ``ExcludeSimpleHostnames``."""
    host = (target.hostname or "").casefold()
    netloc = (target.netloc or "").casefold()
    host_ip = None
    try:
        host_ip = ip_address(host)
    except ValueError:
        pass

    if exclude_simple and (
        ("." not in host and ":" not in host)
        or (host_ip is not None and host_ip.is_loopback)
    ):
        return True

    for raw in exceptions:
        pattern = str(raw).strip().casefold()
        if not pattern:
            continue
        if pattern == "<local>" and (
            ("." not in host and ":" not in host)
            or (host_ip is not None and host_ip.is_loopback)
        ):
            return True
        stripped = pattern.strip("[]")
        if host_ip is not None:
            if "/" in stripped:
                net = parse_macos_cidr(stripped)
                if net is not None and host_ip in net:
                    return True
            elif stripped == "127.0.0.1" and host_ip.version == 4 and host_ip.is_loopback:
                return True
            else:
                try:
                    if host_ip == ip_address(stripped):
                        return True
                except ValueError:
                    pass
        if pattern.startswith(".") and (host == pattern[1:] or host.endswith(pattern)):
            return True
        if pattern in {netloc, host} or stripped == host or fnmatchcase(host, pattern) or fnmatchcase(netloc, pattern):
            return True
    return False


def _parse_valid_port(raw_port: Any) -> int | None:
    """Parse a valid TCP port (1..65535), rejecting booleans and malformed values."""
    if raw_port is None or isinstance(raw_port, bool):
        return None
    if isinstance(raw_port, int):
        port = raw_port
    elif isinstance(raw_port, str):
        text = raw_port.strip()
        if not text.isdigit():
            return None
        port = int(text)
    else:
        return None
    return port if 1 <= port <= 65535 else None


def _format_proxy_endpoint(scheme: str, host: str, port: int | None) -> str:
    clean_host = host.strip()
    if "://" in clean_host:
        parsed = parse.urlsplit(clean_host)
        if parsed.port is None and port is not None:
            if (
                not parsed.hostname
                or parsed.username is not None
                or parsed.password is not None
                or parsed.path not in {"", "/"}
                or parsed.query
                or parsed.fragment
                or any(ch.isspace() for ch in clean_host)
            ):
                return _proxy_url(clean_host, scheme)
            valid_port = _parse_valid_port(port)
            if valid_port is None:
                raise NetworkConfigurationError("Invalid macOS proxy port")
            bare_host = parsed.hostname
            formatted_host = f"[{bare_host}]" if ":" in bare_host else bare_host
            return _proxy_url(f"{parsed.scheme}://{formatted_host}:{valid_port}", scheme)
        return _proxy_url(clean_host, scheme)
    bare = clean_host[1:-1] if clean_host.startswith("[") and clean_host.endswith("]") else clean_host
    is_ipv6 = False
    try:
        is_ipv6 = ip_address(bare).version == 6
    except ValueError:
        pass
    formatted_host = f"[{bare}]" if is_ipv6 else bare
    if port is not None:
        valid_port = _parse_valid_port(port)
        if valid_port is None:
            raise NetworkConfigurationError("Invalid macOS proxy port")
        return _proxy_url(f"{scheme}://{formatted_host}:{valid_port}", scheme)
    return _proxy_url(f"{scheme}://{formatted_host}", scheme)


def route_from_cf_proxies(entries: Sequence[dict[str, Any]], *, pac: bool = False) -> ProxyRoute | None:
    """Translate a CFNetwork proxy dictionary array into a TALYX ``ProxyRoute``."""
    for entry in entries:
        proxy_type = entry.get(_CF_PROXY_TYPE_KEY)
        if proxy_type == _CF_PROXY_TYPE_NONE:
            return ProxyRoute(pac=pac)
        if proxy_type in (_CF_PROXY_TYPE_HTTP, _CF_PROXY_TYPE_HTTPS):
            host = entry.get(_CF_PROXY_HOST_KEY)
            port = _parse_valid_port(entry.get(_CF_PROXY_PORT_KEY))
            if not isinstance(host, str) or not host.strip() or port is None:
                continue
            return ProxyRoute(_format_proxy_endpoint("http", host, port), pac=pac)
        if proxy_type == _CF_PROXY_TYPE_SOCKS:
            host = entry.get(_CF_PROXY_HOST_KEY)
            port = _parse_valid_port(entry.get(_CF_PROXY_PORT_KEY))
            if not isinstance(host, str) or not host.strip() or port is None:
                continue
            return ProxyRoute(_format_proxy_endpoint("socks5", host, port), pac=pac)
    if pac:
        raise UnsupportedProxyScript("macOS PAC returned no supported proxy route")
    return None


def fetch_pac_script(
    pac_url: str,
    *,
    timeout: float = _PAC_FETCH_TIMEOUT_S,
    max_bytes: int = _MAX_PAC_BYTES,
) -> str | None:
    """Download a PAC script without using a proxy.

    Returns None when the PAC host is unreachable; raises ``UnsupportedProxyScript`` (fail-closed) on TLS/certificate
    errors, HTTP protocol errors, disallowed schemes, HTML responses, oversized payloads, or empty scripts.
    """
    parsed = parse.urlsplit(pac_url)
    if parsed.scheme.lower() not in {"http", "https", "file"}:
        raise UnsupportedProxyScript("Unsupported PAC URL scheme")
    ssl_ctx = create_system_ssl_context()
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPSHandler(context=ssl_ctx),
    )
    try:
        with opener.open(pac_url, timeout=timeout) as response:
            headers = getattr(response, "headers", None)
            content_type = (headers.get_content_type() if headers is not None else "").lower()
            if content_type in {"text/html", "application/xhtml+xml"}:
                raise UnsupportedProxyScript("macOS rejected the PAC content type")
            raw = response.read(max_bytes + 1)
    except UnsupportedProxyScript:
        raise
    except (ssl.SSLError, http.client.HTTPException) as exc:
        raise UnsupportedProxyScript(f"PAC TLS or protocol verification failed: {exc}") from exc
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, (ssl.SSLError, http.client.HTTPException)):
            raise UnsupportedProxyScript(f"PAC TLS or protocol verification failed: {exc.reason}") from exc
        return None
    except (TimeoutError, OSError):
        return None
    if len(raw) > max_bytes:
        raise UnsupportedProxyScript("PAC script exceeds size limit")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        text = raw.decode("latin-1")
    if not text.strip():
        raise UnsupportedProxyScript("PAC script is empty")
    return text


def resolve_pac(
    pac_url: str | None,
    pac_script: str | None,
    origin: str,
    *,
    evaluate_script: Callable[[str, str], list[dict[str, Any]]] | None = None,
    fetch_script: Callable[[str], str | None] | None = None,
) -> ProxyRoute | None:
    """Evaluate a macOS PAC URL or inline PAC JavaScript via ``CFNetworkCopyProxiesForAutoConfigurationScript``."""
    script = pac_script
    if not script:
        if not pac_url:
            return None
        fetcher = fetch_script or fetch_pac_script
        script = fetcher(pac_url)
        if script is None:
            return None
    if "FindProxyForURL" not in script:
        raise UnsupportedProxyScript("PAC script does not define FindProxyForURL")
    evaluator = evaluate_script or _get_bindings().evaluate_pac_script
    entries = evaluator(script, origin)
    return route_from_cf_proxies(entries, pac=True)


def resolve_cfnetwork_url(
    url: str,
    *,
    skip_pac_urls: Collection[str] = (),
) -> ProxyRoute | None:
    """Resolve a target URL using ``CFNetworkCopyProxiesForURL`` (for WPAD/auto-discovery fallback on macOS)."""
    if sys.platform != "darwin":
        return None
    skipped = {str(item).strip() for item in skip_pac_urls if item}
    entries = _get_bindings().proxies_for_url(url)
    for entry in entries:
        proxy_type = entry.get(_CF_PROXY_TYPE_KEY)
        if proxy_type == _CF_PROXY_TYPE_PAC_JS:
            resolved = resolve_pac(None, entry.get(_CF_PROXY_PAC_JS_KEY), url)
            if resolved is not None:
                return resolved
        elif proxy_type == _CF_PROXY_TYPE_PAC_URL:
            candidate_url = entry.get(_CF_PROXY_PAC_URL_KEY)
            if isinstance(candidate_url, str) and candidate_url.strip() in skipped:
                continue
            resolved = resolve_pac(candidate_url, None, url)
            if resolved is not None:
                return resolved
    return route_from_cf_proxies(entries, pac=False)


def resolve_manual_route(target: parse.SplitResult, scheme: str, settings: dict[str, Any]) -> ProxyRoute:
    """Resolve macOS manual HTTP/HTTPS/SOCKS5 proxies and ``ExceptionsList`` bypass rules."""
    exceptions = settings.get("ExceptionsList") or ()
    exclude_simple = bool(settings.get("ExcludeSimpleHostnames"))
    if macos_bypass(target, exceptions, exclude_simple):
        return ProxyRoute()
    if scheme == "http" and settings.get("HTTPEnable") and settings.get("HTTPProxy"):
        return ProxyRoute(_format_proxy_endpoint("http", str(settings["HTTPProxy"]), settings.get("HTTPPort")))
    if scheme == "https" and settings.get("HTTPSEnable") and settings.get("HTTPSProxy"):
        return ProxyRoute(_format_proxy_endpoint("http", str(settings["HTTPSProxy"]), settings.get("HTTPSPort")))
    if settings.get("SOCKSEnable") and settings.get("SOCKSProxy"):
        return ProxyRoute(_format_proxy_endpoint("socks5", str(settings["SOCKSProxy"]), settings.get("SOCKSPort")))
    return ProxyRoute()
