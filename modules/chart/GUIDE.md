---
name: Chart
description: The workspace's charts, multi-chart panels, indicators and alerts. Read, edit, navigate and manage charts and alerts.
---

Find charts via chart.read_chart {view:"list"}. Active layout/sync/locks appear in view refs.

Usual calls
- Create: chart.write_chart {operation:{op:"create", symbol:"AAPL", timeframe:"1d", chartType?, priceBasis?, adjustment?, indicators:[{name:"sma", params:{period:50}}]}} -> chartId, openTarget; open via platform.panels.open_target {module:"chart", panelType:"main", objectId:"chart:<chartId>"}. Pass symbol (or layers); omitting symbol checks a healthy workspace watchlist instrument only, else invalid_input.
- Edit/undo: chart.read_chart {view:"one", chartId} (canUndo/canRedo, replay, errors), then chart.write_chart {operation:{op:"edit"|"remove"|"delete"|"undo"|"redo", ...}}. Retry indicators: chart.retry_indicator {chartId, instanceId?}.
- Multi-chart: chart.manage_panel {panelId?, arrangement? ("1".."8v"), charts?, activeChartId?, sync?, lockedCharts?, dom?, rightPanel?}.
- Navigate: chart.navigate_chart {chartId, op:"goto_time"|"goto_range"|"jump_latest"|"reset_view"|"set_auto_scale", at?, from?, to?, autoScale?}. goto_range loads [from, to] (max 50,000 bars; clampedReason if clamped).
- Indicators: chart.read_indicator {view:"list"|"one", name, source? ("builtin"|"user"|"derived"), includeSource?, file?}. Derived: source:"derived", name:"<provider>:<key>" (market.read_derived_catalog) or PyneCore "@<provider>/<key>".
- Signals: builtin external_signals (params:{channel}) or pynecore.lib.signals (topic:"indicators"); cannot back alerts.
- Custom script: platform.ai.guide {module:"chart", topic:"indicators"} ("pine"/"mql5"), then chart.write_indicator {operation:{op:"create"|"update"|"delete"|"reload", ...}}.
- Order flow: chartType:"footprint", cvd/delta/liquidity_heatmap, footprint alertconditions. Event jump: objectId:"instrument:<id>/<tf>@YYYY-MM-DD".
- Overlays: write_chart {operation:{op:"create", layers:[layer]}}; op:"remove" removes.
- Alerts: chart.write_alert {operation:{op:"create"|"update"|"update_latest"|"pause"|"resume"|"delete"|"clear_log", ...}}. Watchlists/screens live in Market.

Drawings, templates, backfill/replay/export: platform.ai.guide {module:"chart", topic:"editing"}.

Conventions
- A-share charts open split+dividend adjusted; state price basis when quoting.
- chart.read_data validates timeframe, covers loaded window (bars alone return as soon as requested rows arrive; indicators compute on the full window); report dates.
- Alerts monitor live bars while workspace is open.
