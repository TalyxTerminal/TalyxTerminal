"""Official listing directories: Nasdaq Trader HTTPS directory with official SEC fallback."""

from __future__ import annotations

import json
import logging
import re

from talyx_sdk.i18n import t

from ..common import MarketError
from .base import Source, coverage, row

logger = logging.getLogger(__name__)

NASDAQ = "https://www.nasdaqtrader.com/dynamic/SymDir/"
NASDAQ_HTTPS = NASDAQ
SEC_EXCHANGE_TICKERS_URL = "https://www.sec.gov/files/company_tickers_exchange.json"
SEC_LISTINGS_HEADERS = {
    "User-Agent": "TALYX/1.0 (+https://github.com/TalyxTerminal/TalyxTerminal)",
    "Accept": "application/json",
}
_OTHER_MIC = {"N": "XNYS", "A": "XASE", "P": "ARCX", "Z": "BATS", "V": "IEXG"}
_SEC_EXCHANGE_MIC = {
    "NASDAQ": "XNAS",
    "NYSE": "XNYS",
    "NYSE AMERICAN": "XASE",
    "NYSE ARCA": "ARCX",
    "CBOE": "BATS",
    "BATS": "BATS",
    "IEX": "IEXG",
}
_SUFFIX = re.compile(r"\s+-\s+(Common Stock|Ordinary Shares|American Depositary Shares.*)$")


def _security(name: str, etf: bool) -> tuple[str, str]:
    lowered = name.lower()
    if etf:
        return "fund", "etf"
    if "warrant" in lowered:
        return "warrant", "warrant"
    if re.search(r"\bunits?\b", lowered):
        return "equity", "unit"
    if re.search(r"\brights?\b", lowered):
        return "equity", "rights"
    if "preferred" in lowered or "depositary shares, each representing" in lowered and "preferred" in lowered:
        return "equity", "preferred_stock"
    if "american depositary" in lowered:
        return "equity", "depositary_receipt"
    return "equity", "common_stock"


def _clean_directory_text(raw: bytes) -> str:
    """Decode UTF-8 directory bytes, stripping any UTF-8 BOM and leading blank whitespace."""
    return raw.decode("utf-8", "replace").lstrip("\ufeff\r\n\t ")


def _parse_sec_exchange_tickers(payload: object) -> list[dict]:
    """Parse SEC ``company_tickers_exchange.json`` into fallback US listing candidates."""
    candidates: list[dict] = []
    seen: set[str] = set()
    if isinstance(payload, dict) and isinstance(payload.get("fields"), list) and isinstance(payload.get("data"), list):
        fields = [str(f).strip().lower() for f in payload["fields"]]
        try:
            idx_ticker = fields.index("ticker")
            idx_name = fields.index("name")
        except ValueError:
            return []
        idx_ex = fields.index("exchange") if "exchange" in fields else -1
        for entry in payload["data"]:
            if not isinstance(entry, list) or len(entry) <= max(idx_ticker, idx_name):
                continue
            code = str(entry[idx_ticker] or "").strip().upper()
            name = str(entry[idx_name] or "").strip()
            if not code or code in seen:
                continue
            seen.add(code)
            ex_raw = str(entry[idx_ex] or "").strip().upper() if idx_ex >= 0 and len(entry) > idx_ex else ""
            mic = _SEC_EXCHANGE_MIC.get(ex_raw)
            asset, security = _security(name, False)
            candidates.append(_candidate(code, name or code, asset, security, mic))
    return candidates


class NasdaqListings(Source):
    id = "nasdaqtrader"
    descriptor = {"name": "Nasdaq Trader symbol directory", "sourceIds": ["nasdaqtrader"], "kinds": ["listings"],
                  "assetClasses": ["equity", "fund", "warrant"], "credentials": "none", "paid": False,
                  "supports": ["catalog"]}

    def __init__(self, market):
        super().__init__(market)
        self.last_catalog_degraded: bool = False

    async def describe(self, source_id: str) -> dict:
        return coverage([row({"markets": ["US"]}, "listings")], concurrency=2, rpm=None)

    async def catalog(self, source_id: str, scope: dict, environment: str, cursor: str | None):
        primary_err: MarketError | None = None
        try:
            listed = await self._directory("nasdaqlisted.txt", "Symbol|Security Name|")
            other = await self._directory("otherlisted.txt", "ACT Symbol|Security Name|")
            candidates = []
            for line in listed.splitlines()[1:]:
                parts = line.split("|")
                if len(parts) < 8 or line.startswith("File Creation Time") or parts[3] == "Y":
                    continue
                asset, security = _security(parts[1], parts[6] == "Y")
                candidates.append(_candidate(parts[0], parts[1], asset, security, "XNAS"))
            for line in other.splitlines()[1:]:
                parts = line.split("|")
                if len(parts) < 8 or line.startswith("File Creation Time") or parts[6] == "Y":
                    continue
                asset, security = _security(parts[1], parts[4] == "Y")
                candidates.append(_candidate(parts[0], parts[1], asset, security, _OTHER_MIC.get(parts[2])))
            self.last_catalog_degraded = False
            return candidates, None
        except MarketError as exc:
            primary_err = exc
            logger.warning("nasdaqtrader HTTPS directory failed; attempting official SEC fallback: %s", exc)

        sec_candidates = await self._sec_fallback()
        if sec_candidates:
            self.last_catalog_degraded = True
            logger.info("nasdaqtrader fell back to official SEC exchange directory (%d listings)", len(sec_candidates))
            return sec_candidates, None
        assert primary_err is not None
        raise primary_err

    async def _directory(self, name: str, header: str) -> str:
        """Fetch one symbol directory file over HTTPS; anything else raises ``source_unavailable``."""
        url = NASDAQ_HTTPS + name
        try:
            raw = await self.egress.bytes(self.id, url, timeout=60)
        except MarketError as exc:
            logger.warning(
                "nasdaqtrader https request failed for %s (%s, status=%s): %s",
                name, url, exc.status, exc.message,
            )
            raise
        text = _clean_directory_text(raw)
        if text.startswith(header):
            return text
        snippet = text[:160].replace("\n", " ").replace("\r", " ")
        logger.warning(
            "nasdaqtrader https invalid directory body for %s (%s): bytes=%d snippet=%r",
            name, url, len(raw), snippet,
        )
        raise MarketError(
            "source_unavailable",
            t("nasdaqtrader returned no symbol directory for {name}", name=name),
            source_id=self.id,
        )

    async def _sec_fallback(self) -> list[dict]:
        """Official SEC company_tickers_exchange.json fallback (declarative User-Agent required)."""
        try:
            raw = await self.egress.bytes(
                self.id,
                SEC_EXCHANGE_TICKERS_URL,
                headers=SEC_LISTINGS_HEADERS,
                timeout=30,
            )
        except MarketError as exc:
            logger.warning(
                "nasdaqtrader SEC fallback request failed (%s, status=%s): %s",
                SEC_EXCHANGE_TICKERS_URL, exc.status, exc.message,
            )
            return []
        try:
            payload = json.loads(_clean_directory_text(raw))
        except ValueError as exc:
            logger.warning(
                "nasdaqtrader SEC fallback returned non-JSON (%d bytes): %s",
                len(raw), exc,
            )
            return []
        return _parse_sec_exchange_tickers(payload)


def _candidate(code: str, name: str, asset: str, security: str, mic: str | None) -> dict:
    return {"type": "listing", "market": "US", "code": code.strip(), "name": _SUFFIX.sub("", name.strip()),
            "assetClass": asset, "securityType": security, "currency": "USD", "mic": mic, "calendarId": "XNYS"}
