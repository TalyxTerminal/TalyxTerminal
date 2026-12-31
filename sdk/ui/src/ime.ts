/* IME composition guard shared by the shell and modules via `@talyx/sdk`. */

export interface KeyboardLikeEvent {
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly nativeEvent?: {
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  };
}

/**
 * Returns true while an IME (Chinese/Japanese/Korean input method) is actively composing text.
 * Checks both the event and React's `nativeEvent`, plus legacy `keyCode === 229` (macOS WebKit / Chromium IME).
 */
export function isImeComposing(event: KeyboardLikeEvent | null | undefined): boolean {
  if (!event) return false;
  if (event.isComposing) return true;
  if (event.nativeEvent?.isComposing) return true;
  return event.keyCode === 229 || event.nativeEvent?.keyCode === 229;
}
