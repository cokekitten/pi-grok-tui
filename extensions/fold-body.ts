/**
 * Body click-to-collapse — OSC 8-free fold identity painted into the row.
 *
 * Windows Terminal and xterm.js (wetty) render every OSC 8 hyperlink with a
 * persistent dotted underline that cannot be disabled. Grok Build's pager
 * avoids that by recording hit identity with the painted cells and routing
 * mouse-down against those cells (no hyperlinks on screen).
 *
 * We do the same in pi: a private OSC 9999 marker (zero-width, ignored by
 * terminals that don't implement it) carries the fold id. On press,
 * TuiAltScreen's seam reads the marker from `previousScreen[y]`, injects an
 * OSC 8 hyperlink into that *buffer* for the duration of pi's pressedUrl
 * lookup, then restores. The screen never receives OSC 8.
 *
 * Markers also survive pi's per-line SEGMENT_RESET (`ESC[0m` + OSC 8 close)
 * which made text-registry lookup miss every click.
 */
import { sliceByColumn, Text, visibleWidth } from "@earendil-works/pi-tui";
import { getState } from "./state.ts";

const FOLD_MARKER_RE =
  /\x1b\]9999;pi-grok-tui\/v1\/fold\/([A-Za-z0-9:_-]+)\x07/;

/** Grok Build groknight `bg_hover` — whole-block hover wash. */
export const HOVER_BG = { r: 44, g: 44, b: 44 } as const;

export function foldMarker(id: string): string {
  return `\x1b]9999;pi-grok-tui/v1/fold/${id}\x07`;
}

const HOVER_BG_OPEN = `\x1b[48;2;${HOVER_BG.r};${HOVER_BG.g};${HOVER_BG.b}m`;
const HOVER_BG_CLOSE = "\x1b[49m";
const RESET_BG_RE = /\x1b\[(?:0|49)m/g;

/** Extract the fold id painted into a rendered (or previousScreen) row. */
export function parseFoldMarker(line: string): string | undefined {
  if (!line.includes("\x1b]9999;pi-grok-tui/v1/fold/")) return undefined;
  const m = FOLD_MARKER_RE.exec(line);
  return m?.[1];
}

/**
 * True when inline component render should paint hover bg for `id`.
 * During TuiAltScreen.doRender(), hover is applied as a viewport-only post-pass
 * so mouse motion and wheel scroll reuse Pi's cached transcript without
 * re-rendering chatContainer.
 */
export function isInlineFoldHovered(id: string): boolean {
  const state = getState();
  return (
    state.tuiMode === "fullscreen" &&
    state.clickFoldReady &&
    !state.viewportHoverActive &&
    state.hoveredFoldId === id
  );
}

function paintHoverBg(line: string, width?: number): string {
  if (typeof width === "number" && width > 0) {
    const pad = Math.max(0, width - visibleWidth(line));
    return HOVER_BG_OPEN + line + " ".repeat(pad) + HOVER_BG_CLOSE;
  }
  return HOVER_BG_OPEN + line + HOVER_BG_CLOSE;
}

/**
 * Paint HOVER_BG on a single visible viewport row carrying `foldMarker(id)`
 * while preserving leading indent, the OSC 9999 marker, and any trailing
 * scrollbar cell.
 */
export function paintViewportHoverLine(
  line: string,
  markerIdx: number,
  markerLen: number,
  contentWidth: number,
  totalWidth: number,
  hasScrollbar: boolean,
): string {
  const afterMarkerIdx = markerIdx + markerLen;
  const before = line.slice(0, afterMarkerIdx);
  const rest = line.slice(afterMarkerIdx);
  if (contentWidth <= 0) {
    const body = rest.includes("\x1b[")
      ? rest.replace(RESET_BG_RE, (m) => m + HOVER_BG_OPEN)
      : rest;
    return before + HOVER_BG_OPEN + body + HOVER_BG_CLOSE;
  }
  const leadWidth = visibleWidth(before);
  const targetWidth = Math.max(0, contentWidth - leadWidth);
  if (targetWidth === 0) return line;
  const body = hasScrollbar
    ? sliceByColumn(rest, 0, targetWidth, true)
    : visibleWidth(rest) > targetWidth
      ? sliceByColumn(rest, 0, targetWidth, true)
      : rest;
  const paintedBody = body.includes("\x1b[")
    ? body.replace(RESET_BG_RE, (m) => m + HOVER_BG_OPEN)
    : body;
  const pad = " ".repeat(Math.max(0, targetWidth - visibleWidth(body)));
  const suffix =
    hasScrollbar && totalWidth > contentWidth
      ? sliceByColumn(line, contentWidth, totalWidth - contentWidth, true)
      : "";
  return before + HOVER_BG_OPEN + paintedBody + pad + HOVER_BG_CLOSE + suffix;
}

/**
 * Prefix a final render row with the fold marker (gated; blank rows included
 * so hover paints one rectangle). When `hoveredFoldId` matches outside a
 * viewport-hover frame, wash the row with HOVER_BG (Grok-style block hover).
 */
export function withFoldMarker(line: string, id: string, width?: number): string {
  const state = getState();
  if (state.tuiMode !== "fullscreen" || !state.clickFoldReady) return line;
  const existing = parseFoldMarker(line);
  if (existing && existing !== id) return line;
  const body =
    isInlineFoldHovered(id) ? paintHoverBg(line, width) : line;
  if (existing === id || parseFoldMarker(body) === id) return body;
  return foldMarker(id) + body;
}

type FoldBodyComponent = {
  render(width: number): string[];
  invalidate?(): void;
  handleMouse?(event: unknown): unknown;
};

/** pi 0.85 wraps tool output in MouseRegion (`child` + `onMouse`). */
export function unwrapMouseRegion(component: unknown): unknown {
  if (!component || typeof component !== "object") return component;
  const n = component as {
    child?: unknown;
    onMouse?: unknown;
    render?: unknown;
  };
  if (
    n.child &&
    typeof n.onMouse === "function" &&
    typeof n.render === "function"
  ) {
    return n.child;
  }
  return component;
}

/**
 * Wrap a self-shell / custom renderer so every painted row (including blanks)
 * is indented and carries the fold marker. Spaces go *before* the marker so
 * hover starts on the same column as self-shell chrome.
 */
function sameLines(
  a: readonly string[] | undefined,
  b: readonly string[],
): boolean {
  if (!a) return false;
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function wrapFoldBodyComponent(
  component: FoldBodyComponent,
  id: string,
  pad = 0,
  onRender?: () => void,
): FoldBodyComponent {
  const actualPad = Math.max(0, pad);
  const spaces = actualPad > 0 ? " ".repeat(actualPad) : "";
  let cachedWidth: number | undefined;
  let cachedActive: boolean | undefined;
  let cachedHovered: boolean | undefined;
  let cachedChildLines: readonly string[] | undefined;
  let cachedOut: string[] | undefined;

  return {
    render(width: number) {
      onRender?.();
      const inner = Math.max(1, width - actualPad);
      const childLines = component.render(inner);
      const state = getState();
      const active = state.tuiMode === "fullscreen" && state.clickFoldReady;
      const hovered = isInlineFoldHovered(id);
      if (
        cachedOut &&
        cachedWidth === width &&
        cachedActive === active &&
        cachedHovered === hovered &&
        sameLines(cachedChildLines, childLines)
      ) {
        return cachedOut;
      }
      const out = childLines.map(
        (line) => spaces + withFoldMarker(line, id, inner),
      );
      cachedWidth = width;
      cachedActive = active;
      cachedHovered = hovered;
      cachedChildLines = childLines;
      cachedOut = out;
      return out;
    },
    invalidate() {
      cachedOut = undefined;
      cachedChildLines = undefined;
      component.invalidate?.();
    },
    handleMouse(event: unknown) {
      return component.handleMouse?.(event);
    },
  };
}

/** Session reset: markers live in painted rows, so there is nothing to drop. */
export function clearFoldRegistry(): void {}

/** Mark a Text instance (e.g. contentText that holds title+body rows). */
export function markBodyFold(node: object, id: string): void {
  textInstances.set(node, id);
}

export function unmarkBodyFold(node: object): void {
  textInstances.delete(node);
  textRenderCache.delete(node);
}

/** Mark Text leaves under `root` as fold rows (skip titled chrome + nested tools). */
export function markBodyFoldDeep(
  root: unknown,
  id: string,
  skipMarks: string[],
  depth = 0,
): void {
  if (!root || typeof root !== "object" || depth > 10) return;
  const n = root as Record<string, unknown> & {
    text?: string;
    setText?: unknown;
    children?: unknown[];
    child?: unknown;
    toolName?: string;
    updateDisplay?: unknown;
  };
  for (const m of skipMarks) {
    if (n[m]) return;
  }
  // Do not recurse into nested tools.
  if (typeof n.toolName === "string" && typeof n.updateDisplay === "function" && depth > 0) {
    return;
  }
  if (typeof n.setText === "function" && typeof n.text === "string") {
    registerTextInstance(n, id);
  }
  // pi 0.85 wraps tool output in MouseRegion ({ child, onMouse }).
  if (n.child && typeof n.child === "object") {
    markBodyFoldDeep(n.child, id, skipMarks, depth + 1);
  }
  if (Array.isArray(n.children)) {
    for (const c of n.children) {
      markBodyFoldDeep(c, id, skipMarks, depth + 1);
    }
  }
}

/**
 * Text fold marks must also survive the .js/.ts specifier module split (see
 * click-fold.ts foldRegistry): markBodyFold writes come from the tool-collapse
 * render chain while the Text.prototype patch reads from the installer chain.
 */
const TEXT_INSTANCES_KEY = Symbol.for("pi-grok-tui.foldTextInstances");
const textInstances: WeakMap<object, string> = (() => {
  const g = globalThis as typeof globalThis & {
    [TEXT_INSTANCES_KEY]?: WeakMap<object, string>;
  };
  let m = g[TEXT_INSTANCES_KEY];
  if (!(m instanceof WeakMap)) {
    m = new WeakMap<object, string>();
    g[TEXT_INSTANCES_KEY] = m;
  }
  return m;
})();

function registerTextInstance(node: object, id: string): void {
  textInstances.set(node, id);
}

type TextFoldCacheEntry = {
  id: string;
  rawLines: readonly string[];
  width: number;
  active: boolean;
  hovered: boolean;
  out: string[];
};

const TEXT_CACHE_KEY = Symbol.for("pi-grok-tui.foldTextRenderCache");
const textRenderCache: WeakMap<object, TextFoldCacheEntry> = (() => {
  const g = globalThis as typeof globalThis & {
    [TEXT_CACHE_KEY]?: WeakMap<object, TextFoldCacheEntry>;
  };
  let m = g[TEXT_CACHE_KEY];
  if (!(m instanceof WeakMap)) {
    m = new WeakMap<object, TextFoldCacheEntry>();
    g[TEXT_CACHE_KEY] = m;
  }
  return m;
})();

/** Patch pi Text rendering: marked instances paint fold markers on output rows. */
export function installFoldBodyTextPatch(): () => void {
  const proto = Text.prototype as unknown as {
    render?: (width: number) => string[];
  };
  const original = proto.render;
  if (typeof original !== "function") return () => {};
  proto.render = function (this: object, width: number): string[] {
    const lines = original.call(this, width);
    const id = textInstances.get(this);
    if (!id) {
      textRenderCache.delete(this);
      return lines;
    }
    const state = getState();
    const active = state.tuiMode === "fullscreen" && state.clickFoldReady;
    const hovered = isInlineFoldHovered(id);
    const hit = textRenderCache.get(this);
    if (
      hit &&
      hit.id === id &&
      hit.width === width &&
      hit.active === active &&
      hit.hovered === hovered &&
      sameLines(hit.rawLines, lines)
    ) {
      return hit.out;
    }
    const out = lines.map((l) => withFoldMarker(l, id, width));
    textRenderCache.set(this, {
      id,
      rawLines: lines,
      width,
      active,
      hovered,
      out,
    });
    return out;
  };
  return () => {
    proto.render = original;
  };
}
