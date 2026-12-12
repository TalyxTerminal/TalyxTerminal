"""Third-party sources go through the extension wire, which validates SourceTarget.

sample_target() must therefore fill every field the Instrument schema requires. Official
sources call Market in-process and bypass that validation, so a gap here only breaks
market.data_source implementations installed by users.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from modules.market.backend import admin

REQUIRED = (
    "instrumentId",
    "identityVersion",
    "venueId",
    "symbol",
    "displaySymbol",
    "marketType",
    "assetClass",
    "contractOrientation",
    "calendarId",
    "adjustmentEligible",
)


def _entry(markets: list[str] | None = None, venues: list[str] | None = None,
           asset_classes: list[str] | None = None) -> SimpleNamespace:
    scope = {"assetClasses": asset_classes or ["equity"]}
    if markets:
        scope["markets"] = markets
    if venues:
        scope["venues"] = venues
    return SimpleNamespace(coverage={"rows": [{"scope": scope}]}, descriptor={})


@pytest.mark.parametrize("markets, asset, code", [
    (["CN"], "equity", "600519.SH"),
    (["US"], "equity", "AAPL"),
    (["HK"], "equity", "00700.HK"),
    (["FX"], "fx", "EURUSD=X"),
    (["FX"], "precious_metal", "XAUUSD"),
])
def test_sample_target_for_a_listed_market_carries_required_fields(markets, asset, code):
    target = admin.sample_target(_entry(markets=markets, asset_classes=[asset]), None)
    assert target is not None
    assert target.instrument["symbol"] == code
    assert all(field in target.instrument for field in REQUIRED)
    assert target.instrument["contractOrientation"] == "none"


def test_sample_target_for_a_venue_carries_required_fields():
    target = admin.sample_target(_entry(venues=["binance"]), None)
    assert target is not None
    assert target.instrument["symbol"] == "BTC/USDT"
    assert all(field in target.instrument for field in REQUIRED)
    assert target.instrument["contractOrientation"] == "none"
