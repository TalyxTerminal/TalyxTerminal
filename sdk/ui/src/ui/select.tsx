/* Custom glass single-select dropdown built on `@radix-ui/react-select`.
   Drop-in replacement for native `<select>` call sites: parses `<option>` and
   `<optgroup>` children, renders a single-line truncated combobox trigger with
   one crisp chevron, and portals a scrollable glass listbox into the active
   TxRoot overlay container. */
import {
  Children, forwardRef, Fragment, isValidElement, useCallback, useEffect, useMemo, useRef, useState,
  type ButtonHTMLAttributes, type KeyboardEvent, type MutableRefObject, type ReactElement, type ReactNode, type Ref,
} from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import { isImeComposing } from "../ime";
import { TxIcon } from "./icons";
import { floatGap, join, usePopupScrollInsideModal, usePortalTarget } from "./components";

export interface ParsedSelectOption {
  kind: "option";
  value: string;
  label: string;
  disabled: boolean;
  hidden: boolean;
  title?: string;
}

export interface ParsedSelectGroup {
  kind: "group";
  label: string;
  disabled: boolean;
  options: ParsedSelectOption[];
}

export type ParsedSelectEntry = ParsedSelectOption | ParsedSelectGroup;

export interface TxSelectChangeEvent {
  target: { value: string; name?: string };
  currentTarget: { value: string; name?: string };
}

export interface TxSelectProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "value" | "defaultValue" | "onChange"> {
  value?: string | number | readonly string[];
  defaultValue?: string | number | readonly string[];
  onChange?: (event: TxSelectChangeEvent) => void;
  name?: string;
  readOnly?: boolean;
  /** Pins a visual state for design-system specimens only (`hover | active | focus`). */
  "data-force"?: string;
}

interface OptionElementProps {
  value?: string | number | readonly string[];
  label?: string;
  disabled?: boolean;
  hidden?: boolean;
  title?: string;
  children?: ReactNode;
}

interface OptgroupElementProps {
  label?: string;
  disabled?: boolean;
  children?: ReactNode;
}

const EMPTY_SENTINEL = "\uE000tx-empty\uE001";
const ESCAPE_PREFIX = "\uE000tx-esc:";

/** Collision-free bijection encoding empty string `""` for Radix Select (which forbids `value=""` on Select.Item). */
function encodeSelectValue(raw: string): string {
  if (raw === "") return EMPTY_SENTINEL;
  if (raw === EMPTY_SENTINEL || raw.startsWith(ESCAPE_PREFIX)) return `${ESCAPE_PREFIX}${raw}`;
  return raw;
}

function decodeSelectValue(encoded: string): string {
  if (encoded === EMPTY_SENTINEL) return "";
  if (encoded.startsWith(ESCAPE_PREFIX)) return encoded.slice(ESCAPE_PREFIX.length);
  return encoded;
}

function extractText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return "";
}

function normalizeValue(raw: string | number | readonly string[] | undefined): string {
  if (raw === undefined) return "";
  if (Array.isArray(raw)) return raw.length > 0 ? String(raw[0] ?? "") : "";
  return String(raw);
}

function parseOption(element: ReactElement<OptionElementProps>, inheritedDisabled: boolean): ParsedSelectOption {
  const { value, label: labelAttr, disabled, hidden, title, children } = element.props;
  const label = extractText(children) || (labelAttr ?? "");
  return {
    kind: "option",
    value: value === undefined ? label : normalizeValue(value),
    label,
    disabled: Boolean(disabled || inheritedDisabled),
    hidden: Boolean(hidden),
    ...(title ? { title } : {}),
  };
}

function collectOptions(nodes: ReactNode, inheritedDisabled: boolean, out: ParsedSelectOption[]): void {
  Children.forEach(nodes, child => {
    if (child == null || typeof child === "boolean") return;
    if (Array.isArray(child)) {
      collectOptions(child, inheritedDisabled, out);
      return;
    }
    if (!isValidElement(child)) return;
    if (child.type === Fragment) {
      collectOptions((child.props as { children?: ReactNode }).children, inheritedDisabled, out);
      return;
    }
    if (child.type === "option") {
      out.push(parseOption(child as ReactElement<OptionElementProps>, inheritedDisabled));
    }
  });
}

/** Parses React `<option>` and `<optgroup>` children (including arrays and Fragments) into structured entries. */
export function parseSelectChildren(children: ReactNode): ParsedSelectEntry[] {
  const entries: ParsedSelectEntry[] = [];
  const walk = (nodes: ReactNode) => {
    Children.forEach(nodes, child => {
      if (child == null || typeof child === "boolean") return;
      if (Array.isArray(child)) {
        walk(child);
        return;
      }
      if (!isValidElement(child)) return;
      if (child.type === Fragment) {
        walk((child.props as { children?: ReactNode }).children);
        return;
      }
      if (child.type === "option") {
        entries.push(parseOption(child as ReactElement<OptionElementProps>, false));
      } else if (child.type === "optgroup") {
        const props = child.props as OptgroupElementProps;
        const groupDisabled = Boolean(props.disabled);
        const options: ParsedSelectOption[] = [];
        collectOptions(props.children, groupDisabled, options);
        entries.push({
          kind: "group",
          label: props.label ?? "",
          disabled: groupDisabled,
          options,
        });
      }
    });
  };
  walk(children);
  return entries;
}

/** Flattens parsed select entries into every option in document sequence. */
export function flattenSelectOptions(entries: readonly ParsedSelectEntry[]): ParsedSelectOption[] {
  const out: ParsedSelectOption[] = [];
  for (const entry of entries) {
    if (entry.kind === "option") out.push(entry);
    else out.push(...entry.options);
  }
  return out;
}

function mergeRefs<T>(...refs: (Ref<T> | undefined)[]) {
  return (node: T | null) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === "function") ref(node);
      else (ref as MutableRefObject<T | null>).current = node;
    }
  };
}

/** Shadow-DOM-safe Arrow/Home/End navigation for Radix Select (Radix's internal focusFirst compares
 *  against `document.activeElement`, which stays pinned to the shadow host inside a ShadowRoot). */
function moveShadowSelectFocus(event: KeyboardEvent<HTMLElement>, content: HTMLElement | null): void {
  if (!content || !(content.getRootNode() instanceof ShadowRoot)) return;
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const options = Array.from(content.querySelectorAll<HTMLElement>('[role="option"]:not([data-disabled])'));
  if (!options.length) return;
  const shadow = content.getRootNode() as ShadowRoot;
  const active = shadow.activeElement instanceof HTMLElement ? shadow.activeElement : null;
  const index = active ? options.indexOf(active) : -1;
  const last = options.length - 1;
  const nextIndex = event.key === "ArrowDown"
    ? (index < 0 ? 0 : Math.min(index + 1, last))
    : event.key === "ArrowUp"
      ? (index < 0 ? last : Math.max(index - 1, 0))
      : event.key === "Home"
        ? 0
        : last;
  event.preventDefault();
  options[nextIndex]?.focus({ preventScroll: true });
  options[nextIndex]?.scrollIntoView({ block: "nearest" });
}

export const TxSelect = forwardRef<HTMLButtonElement, TxSelectProps>(function TxSelect(
  {
    value,
    defaultValue,
    onChange,
    name,
    disabled = false,
    readOnly = false,
    className,
    title,
    children,
    onClick,
    onKeyDown,
    onPointerDown,
    ...rest
  },
  forwardedRef,
) {
  const container = usePortalTarget();
  const opener = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const viewportRef = usePopupScrollInsideModal(viewport);
  const directPointerRef = useRef(false);
  const closedByPointerRef = useRef(false);
  const directCleanupRef = useRef<(() => void) | null>(null);
  const closedCleanupRef = useRef<(() => void) | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => () => {
    directCleanupRef.current?.();
    closedCleanupRef.current?.();
  }, []);

  const markPointerFlag = useCallback((
    flag: MutableRefObject<boolean>,
    cleanupSlot: MutableRefObject<(() => void) | null>,
    view: Window,
    originEvent?: Event | null,
    clearOnBubbleClick = false,
  ) => {
    cleanupSlot.current?.();
    flag.current = true;
    const clear = () => {
      cleanupSlot.current?.();
    };
    const onNextPointerDown = (ev: Event) => {
      if (originEvent && ev === originEvent) return;
      clear();
    };
    // Clear deterministically without timers: as soon as any subsequent pointerdown / keydown /
    // pointercancel / blur begins a new interaction (and after bubble click for direct trigger presses,
    // while closedByPointerRef stays set until Trigger.onClick consumes it or the next gesture starts,
    // so <label> default-action synthetic clicks after click bubbling are still suppressed).
    view.addEventListener("pointerdown", onNextPointerDown, true);
    view.addEventListener("keydown", clear, true);
    if (clearOnBubbleClick) view.addEventListener("click", clear, false);
    view.addEventListener("pointercancel", clear, true);
    view.addEventListener("blur", clear);
    cleanupSlot.current = () => {
      view.removeEventListener("pointerdown", onNextPointerDown, true);
      view.removeEventListener("keydown", clear, true);
      if (clearOnBubbleClick) view.removeEventListener("click", clear, false);
      view.removeEventListener("pointercancel", clear, true);
      view.removeEventListener("blur", clear);
      flag.current = false;
      cleanupSlot.current = null;
    };
  }, []);

  const entries = useMemo(() => parseSelectChildren(children), [children]);
  const allOptions = useMemo(() => flattenSelectOptions(entries), [entries]);
  const visibleEntries = useMemo(
    () => entries
      .map(entry => entry.kind === "option"
        ? (entry.hidden ? null : entry)
        : { ...entry, options: entry.options.filter(opt => !opt.hidden) })
      .filter((entry): entry is ParsedSelectEntry => entry !== null && (entry.kind === "option" || entry.options.length > 0)),
    [entries],
  );
  const visibleOptions = useMemo(() => flattenSelectOptions(visibleEntries), [visibleEntries]);
  const hasVisibleOptions = visibleOptions.length > 0;
  const canOpen = !disabled && !readOnly && hasVisibleOptions;

  const isControlled = value !== undefined;
  const [uncontrolledValue, setUncontrolledValue] = useState<string>(() => (
    defaultValue !== undefined ? normalizeValue(defaultValue) : (allOptions[0]?.value ?? "")
  ));
  const selectedValue = isControlled
    ? normalizeValue(value)
    : (allOptions.some(opt => opt.value === uncontrolledValue)
      ? uncontrolledValue
      : (allOptions[0]?.value ?? uncontrolledValue));
  const selectedOption = allOptions.find(opt => opt.value === selectedValue);
  const hasVisibleSelected = visibleOptions.some(opt => opt.value === selectedValue);
  const radixValue = hasVisibleSelected ? encodeSelectValue(selectedValue) : "";

  useEffect(() => {
    if (!canOpen && open) setOpen(false);
  }, [canOpen, open]);

  const shadowNeedsInitialFocusRef = useRef(false);

  const focusShadowInitialOption = useCallback((node: HTMLElement | null) => {
    if (!node || !(node.getRootNode() instanceof ShadowRoot)) return;
    const checked = node.querySelector<HTMLElement>('[role="option"][data-state="checked"]:not([data-disabled])');
    const first = node.querySelector<HTMLElement>('[role="option"]:not([data-disabled])');
    const target = checked ?? first;
    if (target) {
      shadowNeedsInitialFocusRef.current = false;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
    }
  }, []);

  // Inside a ShadowRoot, Radix Select's focusFirst compares against `document.activeElement` (the shadow host),
  // causing focusFirst([selectedItem, content]) to fall through to `content` whenever `isPositioned` settles.
  // Redirect both via rAF and on `content`'s own onFocus so initial focus reliably lands on the checked/first option.
  useEffect(() => {
    if (!open) {
      shadowNeedsInitialFocusRef.current = false;
      return;
    }
    shadowNeedsInitialFocusRef.current = true;
    const frame = window.requestAnimationFrame(() => {
      if (shadowNeedsInitialFocusRef.current) {
        focusShadowInitialOption(content.current);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, focusShadowInitialOption]);

  const handleSelect = useCallback((nextValue: string) => {
    if (disabled || readOnly) return;
    if (!isControlled) setUncontrolledValue(nextValue);
    if (nextValue !== selectedValue) {
      const target = { value: nextValue, name };
      onChange?.({ target, currentTarget: target });
    }
  }, [disabled, isControlled, name, onChange, readOnly, selectedValue]);

  const triggerTitle = title ?? (selectedOption?.title || selectedOption?.label || undefined);
  const triggerRef = useMemo(() => mergeRefs(opener, forwardedRef), [forwardedRef]);
  const ariaLabel = rest["aria-label"];
  const contentAriaProps = ariaLabel
    ? { "aria-label": ariaLabel }
    : rest["aria-labelledby"]
      ? { "aria-labelledby": rest["aria-labelledby"] }
      : rest.id
        ? { "aria-labelledby": rest.id }
        : {};

  const renderItem = (option: ParsedSelectOption, key: string) => (
    <SelectPrimitive.Item
      key={key}
      value={encodeSelectValue(option.value)}
      disabled={option.disabled}
      textValue={option.label}
      className="tx-menu-item"
      data-value={option.value}
      title={option.title ?? option.label}
    >
      <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator asChild>
        <TxIcon className="tx-menu-check" name="check" />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );

  return (
    <>
      <SelectPrimitive.Root
        open={open}
        onOpenChange={next => {
          if (next && !canOpen) return;
          setOpen(next);
        }}
        value={radixValue}
        onValueChange={encoded => handleSelect(decodeSelectValue(encoded))}
        disabled={disabled}
      >
        <SelectPrimitive.Trigger
          {...rest}
          ref={triggerRef}
          aria-haspopup="listbox"
          aria-readonly={readOnly ? true : undefined}
          disabled={disabled}
          title={triggerTitle}
          data-value={selectedValue}
          data-readonly={readOnly ? "" : undefined}
          className={join("tx-select", className)}
          onPointerDown={event => {
            onPointerDown?.(event);
            if (event.defaultPrevented) return;
            if (!canOpen) {
              event.preventDefault();
              return;
            }
            if (event.button === 0 && !event.ctrlKey && event.pointerType === "mouse") {
              markPointerFlag(directPointerRef, directCleanupRef, event.currentTarget.ownerDocument.defaultView ?? window, event.nativeEvent, true);
            }
          }}
          onClick={event => {
            onClick?.(event);
            if (event.defaultPrevented) return;
            if (!canOpen) {
              event.preventDefault();
              return;
            }
            // If an outside/trigger pointerdown just closed the popup, prevent Radix SelectTrigger's internal
            // onClick from re-opening (Radix defaults pointerTypeRef to "touch" until a trigger mouse pointerdown).
            if (closedByPointerRef.current) {
              closedCleanupRef.current?.();
              event.preventDefault();
              return;
            }
            // Clicking an associated <label htmlFor={id}> dispatches a synthetic click on the trigger without
            // a prior trigger pointerdown; open explicitly so label clicks always work even after mouse clicks.
            if (!directPointerRef.current && !open) {
              event.preventDefault();
              event.currentTarget.focus({ preventScroll: true });
              setOpen(true);
            }
          }}
          onKeyDown={event => {
            onKeyDown?.(event);
            if (event.defaultPrevented) return;
            if (!canOpen) {
              if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) {
                event.preventDefault();
              }
              return;
            }
            if (isImeComposing(event)) {
              event.preventDefault();
            }
          }}
        >
          <span className="tx-select-label">{selectedOption?.label ?? ""}</span>
          <SelectPrimitive.Icon asChild>
            <TxIcon name="chevron-down" className="tx-select-chevron" />
          </SelectPrimitive.Icon>
        </SelectPrimitive.Trigger>
        <SelectPrimitive.Portal container={container}>
          <SelectPrimitive.Content
            ref={content}
            position="popper"
            align="start"
            sideOffset={floatGap()}
            collisionPadding={8}
            className="tx-root tx-menu tx-select-menu tx-glass"
            {...contentAriaProps}
            onEscapeKeyDown={event => {
              if (isImeComposing(event)) {
                event.preventDefault();
              }
            }}
            onPointerDownOutside={event => {
              const doc = opener.current?.ownerDocument ?? globalThis.document;
              markPointerFlag(
                closedByPointerRef,
                closedCleanupRef,
                doc?.defaultView ?? window,
                event.detail?.originalEvent ?? null,
              );
            }}
            onFocus={event => {
              if (event.target === event.currentTarget && shadowNeedsInitialFocusRef.current) {
                focusShadowInitialOption(event.currentTarget);
              }
            }}
            onKeyDown={event => moveShadowSelectFocus(event, content.current)}
          >
            <SelectPrimitive.Viewport ref={viewportRef} className="tx-select-viewport">
              {visibleEntries.map((entry, entryIndex) => {
                if (entry.kind === "option") {
                  return renderItem(entry, `o:${entryIndex}:${entry.value}`);
                }
                return (
                  <SelectPrimitive.Group key={`g:${entryIndex}:${entry.label}`}>
                    {entryIndex > 0 && <SelectPrimitive.Separator className="tx-menu-sep" />}
                    {entry.label && (
                      <SelectPrimitive.Label className="tx-menu-label">{entry.label}</SelectPrimitive.Label>
                    )}
                    {entry.options.map((option, optIndex) =>
                      renderItem(option, `g:${entryIndex}:${optIndex}:${option.value}`),
                    )}
                  </SelectPrimitive.Group>
                );
              })}
            </SelectPrimitive.Viewport>
          </SelectPrimitive.Content>
        </SelectPrimitive.Portal>
      </SelectPrimitive.Root>
      {name ? <input type="hidden" name={name} value={selectedValue} disabled={disabled} /> : null}
    </>
  );
});
