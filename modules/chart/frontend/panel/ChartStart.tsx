import { t } from "../i18n";
/* Empty-canvas & error-recovery state rendered inside the authentic full Chart panel chrome:
   - mode="welcome": full Chart toolbar, left drawing rail, right rail (Watchlist / Alerts / Data Window), and bottom
     bar with an empty central canvas and restrained centered prompt; typing any letter/digit opens Symbol Search, and
     picking any symbol from Symbol Search or the right Watchlist rail opens it directly in this panel.
   - mode="error": genuine open failure recovery inside the central canvas (Retry, Symbol search, Network settings). */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { isImeComposing, TxButton, TxIcon, type ModuleContext } from "@talyx/sdk";
import type { Instrument } from "@talyx/vocab";
import { openOverlay, registerBlankPanelPicker, store } from "../store";
import { TopBar } from "./TopBar";
import { DrawingToolbar } from "./DrawingToolbar";
import { BottomBar } from "./BottomBar";
import { BottomPanel } from "../bottom/BottomPanel";
import { RightPanelSplit, RightRail } from "../rail/RightRail";
import { Overlays } from "./Overlays";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String((error as { message?: unknown })?.message ?? error);
}

export function ChartStart({ ctx, panelId, mode = "error", problem = "", onPick, onRetry }: {
  ctx: ModuleContext;
  panelId?: string;
  mode?: "welcome" | "error";
  problem?: string;
  onPick: (instrument: Instrument) => Promise<void>;
  onRetry?: () => Promise<void>;
}) {
  const effectivePanelId = panelId ?? ctx.panelRef?.panelId ?? "chart-start";
  const [shown, setShown] = useState(mode === "error" ? problem : "");
  const [opening, setOpening] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const canvasRef = useRef<HTMLDivElement>(null);
  const pickRef = useRef<(instrument: Instrument) => void>(() => undefined);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => () => { mountedRef.current = false; }, []);

  useEffect(() => {
    setShown(mode === "error" ? problem : "");
  }, [mode, problem]);

  const pick = (instrument: Instrument) => {
    if (busyRef.current) return;
    busyRef.current = true;
    openOverlay(effectivePanelId, null);
    setShown("");
    setOpening(true);
    onPick(instrument).then(
      () => {
        if (!mountedRef.current) return;
        busyRef.current = false;
        setOpening(false);
      },
      error => {
        if (!mountedRef.current) return;
        busyRef.current = false;
        setOpening(false);
        setShown(errorText(error));
      },
    );
  };
  pickRef.current = pick;

  useEffect(
    () => registerBlankPanelPicker(effectivePanelId, instrument => pickRef.current(instrument)),
    [effectivePanelId],
  );

  useEffect(() => {
    if (mode === "welcome" && ctx.active?.get?.()) {
      canvasRef.current?.focus({ preventScroll: true });
    }
  }, [ctx, mode]);

  const openSymbolSearch = (query = "") => {
    if (busyRef.current) return;
    openOverlay(effectivePanelId, { kind: "symbol", mode: "symbol", query });
  };

  const retry = () => {
    if (!onRetry || busyRef.current) return;
    busyRef.current = true;
    setShown("");
    setRetrying(true);
    onRetry().then(
      () => {
        if (!mountedRef.current) return;
        busyRef.current = false;
        setRetrying(false);
      },
      error => {
        if (!mountedRef.current) return;
        busyRef.current = false;
        setRetrying(false);
        setShown(errorText(error));
      },
    );
  };

  const onKey = (event: KeyboardEvent) => {
    if (isImeComposing(event) || busyRef.current) return;
    if (store.getState().overlays[effectivePanelId]) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest("input, textarea, [contenteditable], .monaco-editor, [role=dialog], [role=alertdialog], [role=menu]")) return;
    if (target.closest(".chart-rail-panel, .chart-rail, .chart-bottom, .chart-bottom-panel")) return;
    if (!event.ctrlKey && !event.metaKey && !event.altKey && /^[a-z0-9]$/i.test(event.key)) {
      event.preventDefault();
      openSymbolSearch(event.key);
    }
  };

  return <div className="chart-panel" onKeyDown={onKey}>
    <TopBar
      ctx={ctx}
      panelId={effectivePanelId}
      chartId=""
      binding={() => undefined}
      empty
      opening={opening}
      disabled={retrying}
      onOpenSymbolSearch={() => openSymbolSearch("")}
    />
    <div className="chart-body">
      <RightPanelSplit ctx={ctx} panelId={effectivePanelId}>
        <div className="chart-main">
          <div className="chart-main-row">
            <DrawingToolbar ctx={ctx} panelId={effectivePanelId} disabled />
            <div ref={canvasRef} className="chart-empty-canvas" tabIndex={-1}>
              {mode === "welcome" ? (
                <div className="chart-empty-prompt">
                  <h3 className="chart-start-title">{t("No symbol selected")}</h3>
                  <p className="chart-start-problem">
                    {opening ? t("Opening chart…") : t("Search for a symbol or pick one from Watchlist.")}
                  </p>
                  {shown && <p role="alert" className="chart-alert-error chart-start-error">{shown}</p>}
                  <div className="chart-start-actions">
                    <TxButton variant="primary" size="sm" loading={opening} onClick={() => openSymbolSearch("")}>
                      <TxIcon name="search" />{t("Select symbol")}
                    </TxButton>
                  </div>
                </div>
              ) : (
                <div className="chart-start-card">
                  <TxIcon name="alert" className="chart-start-icon" />
                  <h3 className="chart-start-title">{t("Chart couldn't open")}</h3>
                  <p role="alert" className="chart-start-problem">{opening || retrying ? t("Opening chart…") : shown}</p>
                  <div className="chart-start-actions">
                    {onRetry && <TxButton variant="primary" size="sm" loading={retrying} disabled={opening} onClick={retry}><TxIcon name="refresh" />{t("Retry")}</TxButton>}
                    <TxButton variant={onRetry ? undefined : "primary"} size="sm" disabled={opening || retrying} onClick={() => openSymbolSearch("")}><TxIcon name="search" />{t("Symbol search")}</TxButton>
                    <TxButton variant="quiet" size="sm" onClick={() => ctx.platform?.settings?.open("general")}><TxIcon name="settings" />{t("Network settings")}</TxButton>
                  </div>
                  <p className="chart-muted chart-start-hint">{t("Pick another symbol, or check your proxy in Settings → General → Network.")}</p>
                </div>
              )}
            </div>
          </div>
          <BottomBar ctx={ctx} panelId={effectivePanelId} chartId="" view={() => null} empty />
          <BottomPanel ctx={ctx} panelId={effectivePanelId} />
        </div>
      </RightPanelSplit>
      <RightRail ctx={ctx} panelId={effectivePanelId} />
    </div>
    <Overlays ctx={ctx} panelId={effectivePanelId} />
  </div>;
}
