/**
 * Fullscreen click-to-expand: OSC 8 chrome targets + TUI mouse intercept.
 */
import {
  hyperlink,
  truncateToWidth,
  TuiAltScreen,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import {
  formatChromeLine,
  type ChromeKind,
  type ChromeTheme,
} from "./chrome.ts";
import {
  chromeHint,
  foldUrl,
  isGrokFoldScheme,
  parseFoldId,
} from "./click-fold-core.ts";
import {
  foldMarker,
  installFoldBodyTextPatch,
  paintViewportHoverLine,
  parseFoldMarker,
  withFoldMarker,
} from "./fold-body.ts";
import { bumpFoldHandlersEpoch, getState } from "./state.ts";

const HANDLERS_KEY = Symbol.for("pi-grok-tui.foldRegistry");

type FoldRegistry = {
  handlers: Map<string, () => void>;
  targetIds: WeakMap<object, string>;
  nextId: number;
};

/**
 * Module state must live on globalThis: pi's jiti (moduleCache: false) evaluates
 * this file once per import specifier ("./click-fold.js" vs "./click-fold.ts"),
 * so the installer/dispatcher chain and the render/register chain can hold two
 * separate module instances. A plain Map here made every click dispatch miss
 * its handler (Windows pi 0.99.1). Same pattern as state.ts's Symbol.for key.
 */
function foldRegistry(): FoldRegistry {
  const g = globalThis as typeof globalThis & { [HANDLERS_KEY]?: FoldRegistry };
  let r = g[HANDLERS_KEY];
  if (!r || !(r.handlers instanceof Map) || !(r.targetIds instanceof WeakMap)) {
    r = { handlers: new Map(), targetIds: new WeakMap(), nextId: 1 };
    g[HANDLERS_KEY] = r;
  }
  return r;
}

export function resetFoldHandlers(): void {
  foldRegistry().handlers.clear();
  bumpFoldHandlersEpoch();
}

export function registerFoldHandler(id: string, handler: () => void): void {
  foldRegistry().handlers.set(id, handler);
}

export function dispatchGrokFoldUrl(url: string): boolean {
  if (!isGrokFoldScheme(url)) return false;
  const id = parseFoldId(url);
  if (id) {
    const handler = foldRegistry().handlers.get(id);
    if (handler) {
      try {
        handler();
      } catch {
        /* swallow — never openBrowser a pi-grok-tui URL */
      }
    }
  }
  return true;
}

export function newFoldId(): string {
  const r = foldRegistry();
  const id = `f${r.nextId}`;
  r.nextId += 1;
  return id;
}

export function idForTarget(target: object): string {
  const r = foldRegistry();
  const existing = r.targetIds.get(target);
  if (existing) return existing;
  const id = newFoldId();
  r.targetIds.set(target, id);
  return id;
}

export function thinkingFoldId(timestamp: number): string {
  return `think-${timestamp}`;
}

export function groupFoldId(header: object): string {
  return `${idForTarget(header)}:g`;
}

type OpenUrlHost = {
  openUrl?: (url: string) => void;
  requestRender?: (force?: boolean) => void;
  requestViewRender?: () => void;
  hasOverlay?: () => boolean;
};

type RectLike = { x: number; y: number; width: number; height: number };
type LayoutBoxLike = {
  rect?: RectLike;
  clip?: RectLike;
  children?: LayoutBoxLike[];
  scrollView?: unknown;
};

function findScrollBox(
  node: LayoutBoxLike | undefined,
  scrollView: unknown,
): LayoutBoxLike | undefined {
  if (!node || typeof node !== "object") return undefined;
  if (node.scrollView === scrollView) return node;
  for (const child of node.children ?? []) {
    const hit = findScrollBox(child, scrollView);
    if (hit) return hit;
  }
  return undefined;
}

/** Paint HOVER_BG on visible viewport rows matching hoveredFoldId (O(viewport)). */
function applyViewportFoldHover(
  host: OpenUrlHost,
  screen: string[],
  layout: unknown,
): string[] {
  const state = getState();
  const hoveredId = state.hoveredFoldId;
  if (
    !hoveredId ||
    hoveredId === "prompt-jump" ||
    state.tuiMode !== "fullscreen" ||
    !state.clickFoldReady ||
    host.hasOverlay?.()
  ) {
    return screen;
  }
  const frame = layout as { primaryScrollView?: unknown; root?: LayoutBoxLike } | undefined;
  const scrollView = frame?.primaryScrollView as { isScrollbarVisible?: boolean } | undefined;
  const box = scrollView && frame?.root ? findScrollBox(frame.root, scrollView) : undefined;
  const rect = box?.rect;
  const clip = box?.clip ?? rect;
  const minRow = rect && clip ? Math.max(0, rect.y, clip.y) : 0;
  const maxRow =
    rect && clip
      ? Math.min(screen.length, rect.y + rect.height, clip.y + clip.height)
      : screen.length;
  if (maxRow <= minRow) return screen;
  if (rect && rect.x !== 0) return screen;

  const hasScrollbar = Boolean(scrollView?.isScrollbarVisible);
  const totalWidth = rect ? rect.width : 0;
  const contentWidth =
    rect && clip
      ? Math.min(rect.width - (hasScrollbar ? 1 : 0), clip.width)
      : 0;

  const marker = foldMarker(hoveredId);
  let result: string[] | undefined;
  for (let row = minRow; row < maxRow; row++) {
    const line = screen[row];
    if (typeof line !== "string") continue;
    if (line.includes("\x1b_G") || line.includes("\x1b]1337;")) continue;
    const markerIdx = line.indexOf(marker);
    if (markerIdx < 0) continue;
    if (!result) result = screen.slice();
    result[row] = paintViewportHoverLine(
      line,
      markerIdx,
      marker.length,
      contentWidth,
      totalWidth,
      hasScrollbar,
    );
  }
  return result ?? screen;
}

/** Motion / leave: set hoveredFoldId from the marked row at y. Returns true if it changed. */
export function handleFoldHover(
  rows: unknown[] | undefined,
  y: number | undefined,
  _x?: number,
): boolean {
  const state = getState();
  if (!state.clickFoldReady || state.tuiMode !== "fullscreen") return false;
  let next: string | undefined;
  if (
    Array.isArray(rows) &&
    rows.length > 0 &&
    typeof y === "number" &&
    Number.isFinite(y)
  ) {
    const idx = Math.max(0, Math.min(rows.length - 1, y));
    const row = rows[idx];
    if (typeof row === "string") {
      next = parseFoldMarker(row);
    }
  }
  if (state.hoveredFoldId === next) return false;
  state.hoveredFoldId = next;
  return true;
}

/**
 * Temporarily inject the fold hyperlink for the row at `y` into a frame-buffer
 * row array (pi's previousScreen). Returns a restore function, or undefined
 * when the row is not a registered fold row.
 */
export function injectFoldRow(
  rows: unknown[] | undefined,
  y: number,
): (() => void) | undefined {
  if (!Array.isArray(rows) || rows.length === 0) return undefined;
  const idx = Math.max(0, Math.min(rows.length - 1, y));
  const row = rows[idx];
  if (typeof row !== "string") return undefined;
  const id = parseFoldMarker(row);
  if (!id) return undefined;
  const saved = row;
  // pi's ScrollView / compositeTuiLine emits SEGMENT_RESET (`ESC[0m` + bare
  // OSC 8 close) at column 0, before the scrollbar, and at end-of-line. Re-open
  // the fold URL on every bare OSC 8 close so the fold hit target spans the
  // whole row while preserving any explicit inline OSC 8 URLs.
  const url = foldUrl(id);
  const core = row
    .replace(/\x1b\[0m\x1b\]8;;(?:\x07|\x1b\\)$/, "")
    .replace(/\x1b\]8;;(?:\x07|\x1b\\)/g, `\x1b]8;;${url}\x07`);
  rows[idx] = hyperlink(core, url);
  return () => {
    rows[idx] = saved;
  };
}

/** Swap openUrl for the duration of `fn` so grok fold URLs never hit the browser. */
export function withFoldOpenUrl<T>(host: OpenUrlHost, fn: () => T): T {
  const previous = host.openUrl;
  host.openUrl = (url: string) => {
    if (dispatchGrokFoldUrl(url)) {
      try {
        host.requestRender?.();
      } catch {
        /* ignore */
      }
      return;
    }
    previous?.(url);
  };
  try {
    return fn();
  } finally {
    host.openUrl = previous;
  }
}

export function renderClickableChrome(
  width: number,
  theme: ChromeTheme,
  opts: {
    kind: ChromeKind;
    label: string;
    failedSuffix?: string;
    metaSuffix?: string;
    hintKind: "thinking" | "tool";
    id?: string;
    onClick?: () => void;
  },
): string {
  const state = getState();
  const hint = chromeHint(opts.hintKind, {
    tuiMode: state.tuiMode,
    clickFoldReady: state.clickFoldReady,
  });
  const styled = formatChromeLine(theme, {
    kind: opts.kind,
    label: opts.label,
    failedSuffix: opts.failedSuffix,
    metaSuffix: opts.metaSuffix,
    hint,
  });
  const truncated = truncateToWidth(styled, Math.max(1, width), "");
  const clickable =
    typeof opts.id === "string" &&
    opts.id.length > 0 &&
    typeof opts.onClick === "function";
  if (!clickable) return truncated;
  registerFoldHandler(opts.id!, opts.onClick!);
  // Paint a zero-width OSC 9999 marker (not a hyperlink) so press lookup
  // survives pi's per-line SEGMENT_RESET without drawing underlines.
  return withFoldMarker(truncated, opts.id!, width);
}

function wrapDoRender(
  Ctor: { prototype: { doRender?: () => void } },
  mode: "fullscreen" | "regular",
  enableViewportHover = false,
): (() => void) | undefined {
  const original = Ctor.prototype.doRender;
  if (typeof original !== "function") return undefined;
  Ctor.prototype.doRender = function (this: unknown) {
    const state = getState();
    state.tuiMode = mode;
    if (mode === "regular") state.hoveredFoldId = undefined;
    if (!enableViewportHover) {
      return original.call(this);
    }
    const prevViewportHover = state.viewportHoverActive;
    state.viewportHoverActive = true;
    try {
      return original.call(this);
    } finally {
      state.viewportHoverActive = prevViewportHover;
    }
  };
  return () => {
    Ctor.prototype.doRender = original;
  };
}

export function installClickFoldPatch(): () => void {
  const state = getState();
  state.clickFoldReady = false;

  const altProto = TuiAltScreen.prototype as unknown as {
    handleSelectionMouseEvent?: (event: unknown) => unknown;
    handleViewportInput?: (data: string) => unknown;
    applySearchHighlights?: (screen: string[], layout: unknown) => string[];
    doRender?: () => void;
  };
  const originalMouse = altProto.handleSelectionMouseEvent;
  const originalViewport = altProto.handleViewportInput;
  const originalApplySearch = altProto.applySearchHighlights;
  const useViewportHover = typeof originalApplySearch === "function";
  const restoreAltRender = wrapDoRender(TuiAltScreen, "fullscreen", useViewportHover);
  const restoreMainRender = wrapDoRender(TuiMainScreen, "regular", false);

  if (
    typeof originalMouse !== "function" ||
    !restoreAltRender ||
    !restoreMainRender
  ) {
    restoreAltRender?.();
    restoreMainRender?.();
    return () => {
      state.clickFoldReady = false;
    };
  }

  if (useViewportHover) {
    altProto.applySearchHighlights = function (
      this: OpenUrlHost,
      screen: string[],
      layout: unknown,
    ): string[] {
      const out = originalApplySearch.call(this, screen, layout) ?? screen;
      return applyViewportFoldHover(this, out, layout);
    };
  }

  const requestHoverPaint = (host: OpenUrlHost): void => {
    try {
      if (useViewportHover && typeof host.requestViewRender === "function") {
        host.requestViewRender();
      } else {
        host.requestRender?.();
      }
    } catch {
      /* ignore */
    }
  };

  const isWheelInput = (data: string): boolean => {
    if (data.length >= 9 && data.startsWith("\x1b[<")) {
      const sgr = /^\x1b\[<(\d+);\d+;\d+[Mm]$/.exec(data);
      if (sgr) return (Number.parseInt(sgr[1]!, 10) & 64) !== 0;
    } else if (data.length === 6 && data.startsWith("\x1b[M")) {
      return ((data.charCodeAt(3) - 32) & 64) !== 0;
    }
    return false;
  };

  if (typeof originalViewport === "function") {
    altProto.handleViewportInput = function (this: OpenUrlHost, data: string) {
      if (
        (data === "\x1b[O" || isWheelInput(data)) &&
        handleFoldHover(undefined, undefined)
      ) {
        requestHoverPaint(this);
      }
      return originalViewport.call(this, data);
    };
  }

  altProto.handleSelectionMouseEvent = function (this: OpenUrlHost, event: unknown) {
    const ev = event as {
      release?: boolean;
      x?: number;
      y?: number;
      button?: number;
    } | undefined;
    const rows = (this as { previousScreen?: unknown[] }).previousScreen;
    const motion = !!(ev && (ev.button ?? 0) & 32);
    const dragging = !!(this as { selectionPressActive?: boolean }).selectionPressActive;
    if (!dragging && ev && typeof ev.y === "number" && (ev.release || motion)) {
      if (handleFoldHover(rows, ev.y, ev.x)) {
        requestHoverPaint(this);
      }
    }
    // On unmoved press, pi reads getOsc8LinkAtColumn from previousScreen to
    // compute pressedUrl. Inject the fold hyperlink into that buffer for the
    // duration of the call: the press resolves the fold URL, the release
    // dispatches it, and the screen never receives any OSC 8 (no dotted
    // underlines on Windows Terminal / wetty).
    let restoreRow: (() => void) | undefined;
    if (ev && !ev.release && !motion && typeof ev.y === "number") {
      restoreRow = injectFoldRow(rows, ev.y);
    }
    try {
      return withFoldOpenUrl(this, () => originalMouse.call(this, event));
    } finally {
      restoreRow?.();
    }
  };

  // Body fold links are gated on clickFoldReady at render time, so the Text
  // patch is installed even if the mouse seam failed (it is then inert).
  const restoreBodyText = installFoldBodyTextPatch();

  state.clickFoldReady = true;

  return () => {
    restoreBodyText();
    altProto.handleSelectionMouseEvent = originalMouse;
    if (typeof originalViewport === "function") {
      altProto.handleViewportInput = originalViewport;
    }
    if (useViewportHover) {
      altProto.applySearchHighlights = originalApplySearch;
    }
    restoreAltRender();
    restoreMainRender();
    state.clickFoldReady = false;
    state.hoveredFoldId = undefined;
    state.viewportHoverActive = false;
  };
}
