/**
 * Completed work rollup: collapses contiguous runs of finished Thoughts,
 * tools, codemode batches, and custom chrome rows immediately above an
 * assistant prose response — or above a turn-closing boundary such as a new
 * user message — into a single clickable Grok ◇ summary row with total duration.
 *
 * While a turn is still executing tools or thinking without a closer below it,
 * no rollup forms so live step-by-step progress remains visible.
 */
import { Container, Spacer } from "@earendil-works/pi-tui";
import {
  buildChildLinesFromEntries,
  getChildLinesFormat,
  type ChildLinesEntry,
} from "./child-lines.js";
import {
  RESPONSE_LEFT_PAD,
  type ChromeKind,
  type ChromeTheme,
} from "./chrome.js";
import { isGroupableTool } from "./click-fold-core.js";
import {
  idForTarget,
  registerFoldHandler,
  renderClickableChrome,
} from "./click-fold.js";
import { extractCodemodeCalls, isCodemodeTool } from "./codemode-style.js";
import { isInlineFoldHovered } from "./fold-body.js";
import {
  INTERNAL_MODULES,
  PI_CODING_AGENT,
  importInternal,
} from "./internal-import.js";
import {
  ensureContainerStamped,
  getChildIndex,
  getContainerChangesSince,
  getContainerInvalidateVersion,
  getContainerVersion,
  getParent,
  isAssistantMessageComponent,
  isChatContainer,
  isCustomChromeComponent,
  isNonProseTurnCloserComponent,
  isUserMessageComponent,
  relayoutChild,
  setWorkRollupHooks,
  shouldGapAfter,
} from "./parent-stamp.js";
import {
  clearViewOverride,
  getChatLayoutVersion,
  getFoldHandlersEpoch,
  getState,
  getTimingTimestampsSince,
  getTimingVersion,
  getViewOverride,
  hasAnyExpandOverride,
  isGroupExpanded,
  isWorkRollupExpanded,
  isWorkRollupInitialized,
  markWorkRollupInitialized,
  MIN_EPOCH_MS,
  setWorkRollupExpanded,
  TOOL_FINISHED_AT_KEY,
  TOOL_STARTED_AT_KEY,
} from "./state.js";
import { verbKindForTool } from "./tool-titles.js";

const ROLLUP_PASS_KEY = Symbol.for("pi-grok-tui.rollupPassCache");
const MAX_DISPLAY_BUCKETS = 4;
const NOOP_MOUSE_COMPONENT = Object.freeze({});
const EMPTY_LINES: readonly string[] = Object.freeze([]);
const ONE_BLANK_LINE: readonly string[] = Object.freeze([""]);
const spacerArrayCache = new Map<number, readonly string[]>([
  [0, EMPTY_LINES],
  [1, ONE_BLANK_LINE],
]);
const CODEMODE_WALL_TIME_RE = /^Script (?:completed|failed)\nWall time ([\d.]+) seconds\n/;

function spacerLinesArray(lines: number): string[] {
  const n = lines > 0 ? Math.floor(lines) : 0;
  let cached = spacerArrayCache.get(n);
  if (!cached) {
    cached = Object.freeze(new Array<string>(n).fill(""));
    spacerArrayCache.set(n, cached);
  }
  return cached as string[];
}

type RollupVerbKind =
  | "read"
  | "write"
  | "edit"
  | "search"
  | "dir"
  | "web_fetch"
  | "web_search"
  | "command"
  | "subagent"
  | "script"
  | "todo"
  | "classify"
  | "image"
  | "mcp"
  | "other";

export type ClassifiedChatChild =
  | { kind: "spacer"; lines: number }
  | {
      kind: "transparent";
      child?: object;
      startMs?: number;
      endMs?: number;
    }
  | {
      kind: "thought";
      child: object;
      timestamp?: number;
      startMs?: number;
      endMs?: number;
    }
  | {
      kind: "tool";
      child: object;
      toolName: string;
      args: unknown;
      result?: {
        isError?: boolean;
        details?: unknown;
        timestamp?: number;
        durationMs?: number;
        content?: unknown;
      };
      cwd?: string;
      startMs?: number;
      endMs?: number;
      durationMs?: number;
    }
  | {
      kind: "custom";
      child: object;
      startMs?: number;
      endMs?: number;
    }
  | {
      kind: "prose";
      child: object;
      hasLeadingThinking: boolean;
      timestamp?: number;
      startMs?: number;
      thinkingEndMs?: number;
    }
  | { kind: "closer"; child: object }
  | { kind: "active" }
  | { kind: "boundary" };

export interface WorkRollupSegment {
  startIndex: number;
  endIndex: number;
  proseIndex: number;
  closerIndex: number;
  firstWorkChild: object;
  proseChild: object;
  closerChild: object;
  isProseCloser: boolean;
  absorbsProseLeadingThinking: boolean;
  proseTimestamp?: number;
  proseStartMs?: number;
  proseThinkingEndMs?: number;
  leadBlank: boolean;
  visibleBlocks: number;
  items: ClassifiedChatChild[];
  _summary?: WorkRollupSummary;
  _foldId?: string;
}

export interface WorkRollupScan {
  segments: WorkRollupSegment[];
  byStartIndex: Map<number, WorkRollupSegment>;
  byProseChild: Map<object, WorkRollupSegment>;
  byCloserChild: Map<object, WorkRollupSegment>;
  byFirstChild: Map<object, WorkRollupSegment>;
}

export interface WorkRollupSummary {
  kind: ChromeKind;
  label: string;
  failedSuffix?: string;
  durationMs?: number;
  durationSuffix?: string;
}

function extractEpochMs(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v) && v >= MIN_EPOCH_MS) {
    return v;
  }
  if (typeof v === "string" && v.length > 0) {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed) && parsed >= MIN_EPOCH_MS) {
      return parsed;
    }
  }
  return undefined;
}

function extractExplicitToolDurationMs(
  toolName: string,
  result:
    | {
        durationMs?: unknown;
        content?: unknown;
      }
    | undefined,
): number | undefined {
  if (
    typeof result?.durationMs === "number" &&
    Number.isFinite(result.durationMs) &&
    result.durationMs >= 0
  ) {
    return result.durationMs;
  }
  if (isCodemodeTool(toolName) && Array.isArray(result?.content)) {
    const first = result.content[0] as { type?: unknown; text?: unknown } | undefined;
    if (first && first.type === "text" && typeof first.text === "string") {
      const m = CODEMODE_WALL_TIME_RE.exec(first.text);
      if (m) {
        const sec = Number.parseFloat(m[1]!);
        if (Number.isFinite(sec) && sec >= 0) {
          return sec * 1000;
        }
      }
    }
  }
  return undefined;
}

export function formatRollupDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  if (ms < 59_950) {
    const sec = ms / 1000;
    const formatted = sec < 10 ? sec.toFixed(1) : sec.toFixed(1);
    return `${formatted.replace(/\.0$/, "")}s`;
  }
  if (ms < 3_599_500) {
    const totalSec = Math.round(ms / 1000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }
  const totalMin = Math.round(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function isSpacerNode(c: unknown): c is { lines: number; render(w: number): string[] } {
  if (!c || typeof c !== "object") return false;
  const o = c as Record<string, unknown>;
  if (typeof o.lines !== "number" || typeof o.render !== "function") return false;
  if ("toolName" in o || "updateContent" in o || "rebuild" in o || "text" in o) {
    return false;
  }
  return true;
}

function isToolNode(c: unknown): c is {
  toolName: string;
  args: unknown;
  result?: {
    isError?: boolean;
    details?: unknown;
    timestamp?: number;
    durationMs?: number;
    content?: unknown;
  };
  isPartial?: boolean;
  cwd?: string;
  updateDisplay: () => void;
} {
  if (!c || typeof c !== "object") return false;
  const o = c as Record<string, unknown>;
  return typeof o.toolName === "string" && typeof o.updateDisplay === "function";
}

function isToolRunningLike(t: { isPartial?: boolean; result?: unknown }): boolean {
  if ("isPartial" in t) {
    return Boolean(t.isPartial || t.result == null);
  }
  return t.result == null;
}

const BOUNDARY_CLASSIFIED: ClassifiedChatChild = Object.freeze({ kind: "boundary" });
const ACTIVE_CLASSIFIED: ClassifiedChatChild = Object.freeze({ kind: "active" });

type CachedChildClassification =
  | { tag: "spacer"; lines: number; out: ClassifiedChatChild }
  | {
      tag: "amc";
      isStreaming: boolean;
      lastMessage: unknown;
      contentLen: number;
      lastBlock: unknown;
      stopReason: unknown;
      msgTs: unknown;
      amcTs: unknown;
      liveThinkEndMs: number | undefined;
      liveMsgEndMs: number | undefined;
      out: ClassifiedChatChild;
    }
  | {
      tag: "tool";
      running: boolean;
      toolName: string;
      args: unknown;
      result: unknown;
      cwd: string | undefined;
      startedAt: unknown;
      finishedAt: unknown;
      resTs: unknown;
      resDur: unknown;
      resErr: unknown;
      resDetails: unknown;
      resContent: unknown;
      out: ClassifiedChatChild;
    }
  | {
      tag: "custom";
      hasContent: boolean;
      msg: unknown;
      entry: unknown;
      ts: unknown;
      msgTs: unknown;
      entryTs: unknown;
      out: ClassifiedChatChild;
    }
  | { tag: "static"; out: ClassifiedChatChild };

const childClassificationCache = new WeakMap<object, CachedChildClassification>();

export function classifyChatChild(c: unknown): ClassifiedChatChild {
  if (!c || typeof c !== "object") return BOUNDARY_CLASSIFIED;

  const hit = childClassificationCache.get(c);

  if (isSpacerNode(c)) {
    if (hit && hit.tag === "spacer" && hit.lines === c.lines) {
      return hit.out;
    }
    const out: ClassifiedChatChild = { kind: "spacer", lines: c.lines };
    childClassificationCache.set(c, { tag: "spacer", lines: c.lines, out });
    return out;
  }

  if (isAssistantMessageComponent(c)) {
    const amc = c as {
      isStreaming?: boolean;
      timestamp?: unknown;
      lastMessage?: {
        timestamp?: number;
        stopReason?: string;
        content?: Array<{ type?: string; text?: string; thinking?: string; redacted?: boolean }>;
      };
    };
    const msg = amc.lastMessage;
    const isStreaming = Boolean(amc.isStreaming);
    const content = Array.isArray(msg?.content) ? msg.content : [];
    const contentLen = content.length;
    const lastBlock = contentLen > 0 ? content[contentLen - 1] : undefined;
    const stopReason = msg?.stopReason;
    const state = getState();
    const msgTs = msg?.timestamp;
    const amcTs = amc.timestamp;
    const liveThinkEndMs =
      typeof msgTs === "number" ? state.thinkingEndByTimestamp.get(msgTs) : undefined;
    const liveMsgEndMs =
      typeof msgTs === "number" ? state.messageEndByTimestamp.get(msgTs) : undefined;

    if (
      hit &&
      hit.tag === "amc" &&
      hit.isStreaming === isStreaming &&
      hit.lastMessage === msg &&
      hit.contentLen === contentLen &&
      hit.lastBlock === lastBlock &&
      hit.stopReason === stopReason &&
      hit.msgTs === msgTs &&
      hit.amcTs === amcTs &&
      hit.liveThinkEndMs === liveThinkEndMs &&
      hit.liveMsgEndMs === liveMsgEndMs
    ) {
      return hit.out;
    }

    const firstTextIdx = content.findIndex(
      (b) => b?.type === "text" && typeof b.text === "string" && b.text.trim().length > 0,
    );
    const hasProse = firstTextIdx >= 0;

    const thinkingIdxs: number[] = [];
    for (let i = 0; i < contentLen; i++) {
      const b = content[i];
      if (
        b?.type === "thinking" &&
        !b.redacted &&
        typeof b.thinking === "string" &&
        b.thinking.trim().length > 0
      ) {
        thinkingIdxs.push(i);
      }
    }
    const hasThinking = thinkingIdxs.length > 0;
    const hasToolCalls = content.some((b) => b?.type === "toolCall");
    const hasStandaloneError =
      !hasToolCalls &&
      !hasThinking &&
      (stopReason === "aborted" || stopReason === "error" || stopReason === "length");

    const msgStartMs = extractEpochMs(msgTs);
    const entryEndMs = extractEpochMs(amcTs);

    const prevOut = hit?.tag === "amc" ? hit.out : undefined;
    let out: ClassifiedChatChild;
    if (hasProse) {
      const hasLeadingThinking =
        hasThinking && thinkingIdxs.every((idx) => idx < firstTextIdx);
      const thinkingEndMs = liveThinkEndMs ?? entryEndMs ?? msgStartMs;
      if (
        prevOut?.kind === "prose" &&
        prevOut.child === c &&
        prevOut.hasLeadingThinking === hasLeadingThinking &&
        prevOut.timestamp === msgTs &&
        prevOut.startMs === msgStartMs &&
        prevOut.thinkingEndMs === thinkingEndMs
      ) {
        out = prevOut;
      } else {
        out = {
          kind: "prose",
          child: c,
          hasLeadingThinking,
          timestamp: msgTs,
          startMs: msgStartMs,
          thinkingEndMs,
        };
      }
    } else if (isStreaming) {
      out = ACTIVE_CLASSIFIED;
    } else if (hasStandaloneError) {
      out = prevOut?.kind === "closer" && prevOut.child === c
        ? prevOut
        : { kind: "closer", child: c };
    } else {
      const startMs = msgStartMs ?? entryEndMs;
      const endMs = entryEndMs ?? liveMsgEndMs ?? liveThinkEndMs ?? msgStartMs;
      if (hasThinking) {
        out =
          prevOut?.kind === "thought" &&
          prevOut.child === c &&
          prevOut.timestamp === msgTs &&
          prevOut.startMs === startMs &&
          prevOut.endMs === endMs
            ? prevOut
            : { kind: "thought", child: c, timestamp: msgTs, startMs, endMs };
      } else {
        out =
          prevOut?.kind === "transparent" &&
          prevOut.child === c &&
          prevOut.startMs === startMs &&
          prevOut.endMs === endMs
            ? prevOut
            : { kind: "transparent", child: c, startMs, endMs };
      }
    }

    childClassificationCache.set(c, {
      tag: "amc",
      isStreaming,
      lastMessage: msg,
      contentLen,
      lastBlock,
      stopReason,
      msgTs,
      amcTs,
      liveThinkEndMs,
      liveMsgEndMs,
      out,
    });
    return out;
  }

  if (isToolNode(c)) {
    const running = isToolRunningLike(c);
    const rec = c as unknown as Record<symbol, unknown>;
    const startedAt = rec[TOOL_STARTED_AT_KEY];
    const finishedAt = rec[TOOL_FINISHED_AT_KEY];
    const res = c.result;
    const resTs = res?.timestamp;
    const resDur = res?.durationMs;
    const resErr = res?.isError;
    const resDetails = res?.details;
    const resContent = res?.content;

    if (
      hit &&
      hit.tag === "tool" &&
      hit.running === running &&
      hit.toolName === c.toolName &&
      hit.args === c.args &&
      hit.result === res &&
      hit.cwd === c.cwd &&
      hit.startedAt === startedAt &&
      hit.finishedAt === finishedAt &&
      hit.resTs === resTs &&
      hit.resDur === resDur &&
      hit.resErr === resErr &&
      hit.resDetails === resDetails &&
      hit.resContent === resContent
    ) {
      return hit.out;
    }

    let out: ClassifiedChatChild;
    if (running) {
      out = ACTIVE_CLASSIFIED;
    } else {
      const durationMs = extractExplicitToolDurationMs(c.toolName, res);
      const liveStartMs = extractEpochMs(startedAt);
      const finishMs = extractEpochMs(resTs) ?? extractEpochMs(finishedAt);
      const derivedStartMs =
        finishMs !== undefined && durationMs !== undefined
          ? finishMs - durationMs
          : undefined;
      const startMs = liveStartMs ?? derivedStartMs ?? finishMs;
      const endMs =
        finishMs ??
        (liveStartMs !== undefined && durationMs !== undefined
          ? liveStartMs + durationMs
          : liveStartMs);
      out = {
        kind: "tool",
        child: c,
        toolName: c.toolName,
        args: c.args,
        result: res,
        cwd: c.cwd,
        startMs,
        endMs,
        durationMs,
      };
    }

    childClassificationCache.set(c, {
      tag: "tool",
      running,
      toolName: c.toolName,
      args: c.args,
      result: res,
      cwd: c.cwd,
      startedAt,
      finishedAt,
      resTs,
      resDur,
      resErr,
      resDetails,
      resContent,
      out,
    });
    return out;
  }

  if (isCustomChromeComponent(c)) {
    const custom = c as {
      hasContent?: () => boolean;
      timestamp?: unknown;
      message?: { timestamp?: unknown };
      entry?: { timestamp?: unknown };
    };
    const hasContent =
      typeof custom.hasContent === "function" ? Boolean(custom.hasContent()) : true;
    const msg = custom.message;
    const entry = custom.entry;
    const ts = custom.timestamp;
    const msgTs = msg?.timestamp;
    const entryTs = entry?.timestamp;

    if (
      hit &&
      hit.tag === "custom" &&
      hit.hasContent === hasContent &&
      hit.msg === msg &&
      hit.entry === entry &&
      hit.ts === ts &&
      hit.msgTs === msgTs &&
      hit.entryTs === entryTs
    ) {
      return hit.out;
    }

    const tsMs =
      extractEpochMs(msgTs) ?? extractEpochMs(ts) ?? extractEpochMs(entryTs);
    const out: ClassifiedChatChild = hasContent
      ? { kind: "custom", child: c, startMs: tsMs, endMs: tsMs }
      : { kind: "transparent", child: c };
    childClassificationCache.set(c, {
      tag: "custom",
      hasContent,
      msg,
      entry,
      ts,
      msgTs,
      entryTs,
      out,
    });
    return out;
  }

  if (hit && hit.tag === "static") {
    return hit.out;
  }
  const out: ClassifiedChatChild = isNonProseTurnCloserComponent(c)
    ? { kind: "closer", child: c }
    : BOUNDARY_CLASSIFIED;
  childClassificationCache.set(c, { tag: "static", out });
  return out;
}

function needsLeadBlankBeforeIndex(
  children: readonly unknown[],
  classified: readonly ClassifiedChatChild[],
  startIndex: number,
): boolean {
  for (let k = startIndex - 1; k >= 0; k--) {
    const item = classified[k]!;
    if (item.kind === "transparent") continue;
    if (item.kind === "spacer") {
      if (item.lines > 0) return false;
      continue;
    }
    return shouldGapAfter(children[k]);
  }
  return false;
}

function countVisibleBlocks(
  items: readonly ClassifiedChatChild[],
  absorbsProseLeadingThinking: boolean,
): number {
  let blocks = 0;
  let prevNonSpacerWasGroupableTool = false;

  for (const item of items) {
    if (item.kind === "spacer") continue;
    if (item.kind === "transparent") {
      // AssistantMessage wrapper breaks tool-collapse's sibling groupRunRange
      prevNonSpacerWasGroupableTool = false;
      continue;
    }
    if (item.kind === "thought" || item.kind === "custom") {
      blocks += 1;
      prevNonSpacerWasGroupableTool = false;
      continue;
    }
    if (item.kind === "tool") {
      const groupable = isGroupableTool(item.toolName);
      if (groupable && prevNonSpacerWasGroupableTool) {
        continue;
      }
      blocks += 1;
      prevNonSpacerWasGroupableTool = groupable;
      continue;
    }
    prevNonSpacerWasGroupableTool = false;
  }

  if (absorbsProseLeadingThinking) {
    blocks += 1;
  }
  return blocks;
}

function isRealWorkItem(item: ClassifiedChatChild): boolean {
  return item.kind === "thought" || item.kind === "tool" || item.kind === "custom";
}

function scanSegmentsRange(
  children: readonly unknown[],
  classified: readonly ClassifiedChatChild[],
  startAt: number,
  target: WorkRollupScan,
): void {
  let segStart: number | null = null;
  let lastWorkIndex: number | null = null;
  let firstRealWorkIndex: number | null = null;

  for (let i = startAt; i < classified.length; i++) {
    const item = classified[i]!;

    if (item.kind === "active" || item.kind === "boundary") {
      segStart = null;
      lastWorkIndex = null;
      firstRealWorkIndex = null;
      continue;
    }

    if (item.kind === "spacer") {
      continue;
    }

    if (item.kind === "transparent") {
      // Include leading transparent Assistant([toolCall]) wrapper so its start
      // timestamp is captured with the segment, if real work follows.
      if (segStart === null && item.startMs !== undefined) {
        segStart = i;
      }
      continue;
    }

    if (isRealWorkItem(item)) {
      if (segStart === null) {
        segStart = i;
      }
      if (firstRealWorkIndex === null) {
        firstRealWorkIndex = i;
      }
      lastWorkIndex = i;
      continue;
    }

    if (item.kind === "prose" || item.kind === "closer") {
      if (
        segStart !== null &&
        firstRealWorkIndex !== null &&
        lastWorkIndex !== null &&
        lastWorkIndex < i
      ) {
        const isProse = item.kind === "prose";
        const absorbsThinking = isProse ? item.hasLeadingThinking : false;
        const slice = classified.slice(segStart, lastWorkIndex + 1);
        const visibleBlocks = countVisibleBlocks(slice, absorbsThinking);
        if (visibleBlocks >= 2) {
          const firstWorkChild = children[firstRealWorkIndex] as object;
          const seg: WorkRollupSegment = {
            startIndex: segStart,
            endIndex: lastWorkIndex,
            proseIndex: i,
            closerIndex: i,
            firstWorkChild,
            proseChild: item.child,
            closerChild: item.child,
            isProseCloser: isProse,
            absorbsProseLeadingThinking: absorbsThinking,
            proseTimestamp: isProse ? item.timestamp : undefined,
            proseStartMs: isProse ? item.startMs : undefined,
            proseThinkingEndMs: isProse ? item.thinkingEndMs : undefined,
            leadBlank: needsLeadBlankBeforeIndex(children, classified, segStart),
            visibleBlocks,
            items: slice,
          };
          target.segments.push(seg);
          target.byStartIndex.set(segStart, seg);
          if (isProse) {
            target.byProseChild.set(item.child, seg);
          }
          target.byCloserChild.set(item.child, seg);
          target.byFirstChild.set(firstWorkChild, seg);
        }
      }
      segStart = null;
      lastWorkIndex = null;
      firstRealWorkIndex = null;
    }
  }
}

function buildWorkRollupScan(
  children: readonly unknown[],
  classified: readonly ClassifiedChatChild[],
): WorkRollupScan {
  const scan: WorkRollupScan = {
    segments: [],
    byStartIndex: new Map<number, WorkRollupSegment>(),
    byProseChild: new Map<object, WorkRollupSegment>(),
    byCloserChild: new Map<object, WorkRollupSegment>(),
    byFirstChild: new Map<object, WorkRollupSegment>(),
  };
  scanSegmentsRange(children, classified, 0, scan);
  return scan;
}

export function scanChatWorkRollups(children: readonly unknown[]): WorkRollupScan {
  const classified = new Array<ClassifiedChatChild>(children.length);
  for (let i = 0; i < children.length; i++) {
    classified[i] = classifyChatChild(children[i]);
  }
  return buildWorkRollupScan(children, classified);
}

interface CachedContainerScan {
  globalVersion: number;
  timingVersion: number;
  containerVersion: number;
  scanRevision: number;
  toolViewMode: string;
  globalExpanded: boolean;
  len: number;
  first: unknown;
  last: unknown;
  childrenSnap: unknown[];
  classifiedSnap: ClassifiedChatChild[];
  activeIndices: number[];
  scan: WorkRollupScan;
}

const containerScanCache = new WeakMap<object, CachedContainerScan>();

function findDirtyIndexFromRecentTiming(
  children: readonly unknown[],
  recentTimestamps: readonly number[],
): number | undefined {
  if (recentTimestamps.length === 0) return undefined;
  const searchStart = Math.max(0, children.length - 32);
  let minIdx = Number.POSITIVE_INFINITY;
  for (let t = 0; t < recentTimestamps.length; t++) {
    const targetTs = recentTimestamps[t]!;
    let found = -1;
    for (let i = children.length - 1; i >= searchStart; i--) {
      const c = children[i];
      if (!isAssistantMessageComponent(c)) continue;
      const msgTs = (c as { lastMessage?: { timestamp?: unknown } }).lastMessage?.timestamp;
      if (msgTs === targetTs) {
        found = i;
        break;
      }
    }
    if (found < 0) return undefined;
    if (found < minIdx) minIdx = found;
  }
  return minIdx === Number.POSITIVE_INFINITY ? undefined : minIdx;
}

function isScanResetKind(kind: ClassifiedChatChild["kind"]): boolean {
  return kind === "prose" || kind === "closer" || kind === "active" || kind === "boundary";
}

function getOrBuildContainerScanEntry(
  container: { children?: unknown[] },
): CachedContainerScan {
  const children = container.children ?? [];
  const len = children.length;
  const state = getState();
  const curGlobalVer = getChatLayoutVersion();
  const curTimingVer = getTimingVersion();
  const curContainerVer = getContainerVersion(container);
  const first = len > 0 ? children[0] : undefined;
  const last = len > 0 ? children[len - 1] : undefined;
  const hit = containerScanCache.get(container);

  if (
    hit &&
    hit.globalVersion === curGlobalVer &&
    hit.timingVersion === curTimingVer &&
    hit.containerVersion === curContainerVer &&
    hit.toolViewMode === state.toolViewMode &&
    hit.globalExpanded === state.globalExpanded &&
    hit.len === len &&
    hit.first === first &&
    hit.last === last
  ) {
    let tailOk = true;
    for (let i = 0; i < hit.activeIndices.length; i++) {
      const idx = hit.activeIndices[i]!;
      if (
        idx >= len ||
        children[idx] !== hit.childrenSnap[idx] ||
        classifyChatChild(children[idx]) !== hit.classifiedSnap[idx]
      ) {
        tailOk = false;
        break;
      }
    }
    if (tailOk) {
      const tailStart = Math.max(0, len - 4);
      for (let idx = tailStart; idx < len; idx++) {
        if (
          children[idx] !== hit.childrenSnap[idx] ||
          classifyChatChild(children[idx]) !== hit.classifiedSnap[idx]
        ) {
          tailOk = false;
          break;
        }
      }
    }
    if (tailOk) {
      return hit;
    }
  }

  // Incremental suffix rescan when only a suffix of chatContainer mutated or timing updated.
  if (
    hit &&
    hit.globalVersion === curGlobalVer &&
    hit.toolViewMode === state.toolViewMode &&
    hit.globalExpanded === state.globalExpanded &&
    len > 0 &&
    hit.len > 0 &&
    hit.first === first
  ) {
    let dirtyFrom: number | undefined;
    let canIncremental = true;

    if (hit.containerVersion !== curContainerVer) {
      const changes = getContainerChangesSince(container, hit.containerVersion);
      if (changes.kind === "partial") {
        dirtyFrom = changes.minIndex;
      } else if (changes.kind === "full") {
        canIncremental = false;
      }
    } else if (len !== hit.len || last !== hit.last) {
      // Direct .children mutation bypassing addChild/removeChild.
      canIncremental = false;
    }

    if (canIncremental && hit.timingVersion !== curTimingVer) {
      const updatedTs = getTimingTimestampsSince(hit.timingVersion);
      const timingIdx =
        updatedTs === undefined
          ? undefined
          : updatedTs.length === 0
            ? children.length
            : findDirtyIndexFromRecentTiming(children, updatedTs);
      if (timingIdx === undefined) {
        canIncremental = false;
      } else if (timingIdx < children.length) {
        dirtyFrom = dirtyFrom === undefined ? timingIdx : Math.min(dirtyFrom, timingIdx);
      } else {
        hit.timingVersion = curTimingVer;
      }
    }

    if (canIncremental) {
      // Also check any tracked active items and the trailing 4 items.
      for (let i = 0; i < hit.activeIndices.length; i++) {
        const idx = hit.activeIndices[i]!;
        if (
          idx >= len ||
          children[idx] !== hit.childrenSnap[idx] ||
          classifyChatChild(children[idx]) !== hit.classifiedSnap[idx]
        ) {
          dirtyFrom = dirtyFrom === undefined ? idx : Math.min(dirtyFrom, idx);
        }
      }
      const tailStart = Math.max(0, Math.min(len, hit.len) - 4);
      for (let idx = tailStart; idx < Math.min(len, hit.len); idx++) {
        if (
          children[idx] !== hit.childrenSnap[idx] ||
          classifyChatChild(children[idx]) !== hit.classifiedSnap[idx]
        ) {
          dirtyFrom = dirtyFrom === undefined ? idx : Math.min(dirtyFrom, idx);
        }
      }
    }

    if (canIncremental && dirtyFrom !== undefined && dirtyFrom > 0 && dirtyFrom <= hit.len) {
      const startReclassify = Math.min(dirtyFrom, len);
      let suffixUnchanged = len === hit.len;
      const newItems = new Array<ClassifiedChatChild>(len - startReclassify);
      for (let i = startReclassify; i < len; i++) {
        const child = children[i];
        const item = classifyChatChild(child);
        newItems[i - startReclassify] = item;
        if (
          suffixUnchanged &&
          (child !== hit.childrenSnap[i] || item !== hit.classifiedSnap[i])
        ) {
          suffixUnchanged = false;
        }
      }

      if (suffixUnchanged) {
        // Check if any segment starting strictly after startReclassify had its leadBlank flip.
        let leadOk = true;
        const segs = hit.scan.segments;
        for (let s = segs.length - 1; s >= 0; s--) {
          const seg = segs[s]!;
          if (seg.startIndex <= startReclassify) break;
          if (needsLeadBlankBeforeIndex(children, hit.classifiedSnap, seg.startIndex) !== seg.leadBlank) {
            leadOk = false;
            break;
          }
        }
        if (leadOk) {
          hit.containerVersion = curContainerVer;
          hit.timingVersion = curTimingVer;
          hit.last = last;
          return hit;
        }
      }

      // Apply suffix updates to snapshots and activeIndices.
      hit.childrenSnap.length = len;
      hit.classifiedSnap.length = len;
      const nextActive: number[] = [];
      for (let i = 0; i < hit.activeIndices.length; i++) {
        const idx = hit.activeIndices[i]!;
        if (idx < startReclassify) nextActive.push(idx);
      }
      for (let i = startReclassify; i < len; i++) {
        const item = newItems[i - startReclassify]!;
        hit.childrenSnap[i] = children[i];
        hit.classifiedSnap[i] = item;
        if (item.kind === "active") nextActive.push(i);
      }
      hit.activeIndices = nextActive;

      // Walk backwards from startReclassify - 1 to the nearest segment reset boundary.
      let rescanStart = 0;
      for (let k = startReclassify - 1; k >= 0; k--) {
        if (isScanResetKind(hit.classifiedSnap[k]!.kind)) {
          rescanStart = k + 1;
          break;
        }
      }

      // Pop any segments whose closer is at or after rescanStart (or whose startIndex >= startReclassify).
      const segs = hit.scan.segments;
      while (segs.length > 0 && segs[segs.length - 1]!.closerIndex >= rescanStart) {
        const dropped = segs.pop()!;
        hit.scan.byStartIndex.delete(dropped.startIndex);
        if (dropped.isProseCloser) hit.scan.byProseChild.delete(dropped.proseChild);
        hit.scan.byCloserChild.delete(dropped.closerChild);
        hit.scan.byFirstChild.delete(dropped.firstWorkChild);
      }

      scanSegmentsRange(children, hit.classifiedSnap, rescanStart, hit.scan);
      hit.len = len;
      hit.first = first;
      hit.last = last;
      hit.containerVersion = curContainerVer;
      hit.timingVersion = curTimingVer;
      hit.scanRevision += 1;
      return hit;
    }
  }

  const classified = new Array<ClassifiedChatChild>(len);
  const activeIndices: number[] = [];
  let allSameAsHit = Boolean(hit && hit.len === len);
  for (let i = 0; i < len; i++) {
    const child = children[i];
    const item = classifyChatChild(child);
    classified[i] = item;
    if (item.kind === "active") {
      activeIndices.push(i);
    }
    if (
      allSameAsHit &&
      (child !== hit!.childrenSnap[i] || item !== hit!.classifiedSnap[i])
    ) {
      allSameAsHit = false;
    }
  }

  if (allSameAsHit && hit) {
    let leadBlanksMatch = true;
    for (let s = 0; s < hit.scan.segments.length; s++) {
      const seg = hit.scan.segments[s]!;
      if (needsLeadBlankBeforeIndex(children, classified, seg.startIndex) !== seg.leadBlank) {
        leadBlanksMatch = false;
        break;
      }
    }
    if (leadBlanksMatch) {
      hit.globalVersion = curGlobalVer;
      hit.timingVersion = curTimingVer;
      hit.containerVersion = curContainerVer;
      hit.toolViewMode = state.toolViewMode;
      hit.globalExpanded = state.globalExpanded;
      return hit;
    }
  }

  const scan = buildWorkRollupScan(children, classified);
  const entry: CachedContainerScan = {
    globalVersion: curGlobalVer,
    timingVersion: curTimingVer,
    containerVersion: curContainerVer,
    scanRevision: (hit?.scanRevision ?? 0) + 1,
    toolViewMode: state.toolViewMode,
    globalExpanded: state.globalExpanded,
    len,
    first,
    last,
    childrenSnap: children.slice(),
    classifiedSnap: classified,
    activeIndices,
    scan,
  };
  containerScanCache.set(container, entry);
  return entry;
}

function getOrBuildContainerScan(container: { children?: unknown[] }): WorkRollupScan {
  return getOrBuildContainerScanEntry(container).scan;
}

function computeSegmentDurationMs(seg: WorkRollupSegment): number | undefined {
  let minStartMs: number | undefined;
  let maxEndMs: number | undefined;
  let hasUntimedNonTool = false;
  let allToolsTimed = true;
  let timedToolCount = 0;
  let toolDurationSum = 0;

  for (const item of seg.items) {
    if (
      item.kind === "transparent" ||
      item.kind === "thought" ||
      item.kind === "tool" ||
      item.kind === "custom"
    ) {
      if (item.startMs !== undefined) {
        minStartMs =
          minStartMs === undefined ? item.startMs : Math.min(minStartMs, item.startMs);
      }
      if (item.endMs !== undefined) {
        maxEndMs =
          maxEndMs === undefined ? item.endMs : Math.max(maxEndMs, item.endMs);
      }
    }

    if (item.kind === "thought" || item.kind === "custom") {
      hasUntimedNonTool = true;
    } else if (item.kind === "tool") {
      if (item.durationMs !== undefined && item.durationMs > 0) {
        timedToolCount += 1;
        toolDurationSum += item.durationMs;
      } else {
        allToolsTimed = false;
      }
    }
  }

  if (seg.isProseCloser) {
    if (seg.absorbsProseLeadingThinking) {
      if (minStartMs === undefined && seg.proseStartMs !== undefined) {
        minStartMs = seg.proseStartMs;
      }
      const endCandidate = seg.proseThinkingEndMs ?? seg.proseStartMs;
      if (endCandidate !== undefined) {
        maxEndMs =
          maxEndMs === undefined ? endCandidate : Math.max(maxEndMs, endCandidate);
      }
    } else if (seg.proseStartMs !== undefined) {
      maxEndMs =
        maxEndMs === undefined
          ? seg.proseStartMs
          : Math.max(maxEndMs, seg.proseStartMs);
    }
  }

  if (minStartMs !== undefined && maxEndMs !== undefined && maxEndMs > minStartMs) {
    return maxEndMs - minStartMs;
  }

  if (
    !hasUntimedNonTool &&
    !seg.absorbsProseLeadingThinking &&
    allToolsTimed &&
    timedToolCount > 0 &&
    toolDurationSum > 0
  ) {
    return toolDurationSum;
  }

  return undefined;
}

function rollupVerbKind(toolName: string): RollupVerbKind {
  const lower = toolName.toLowerCase();
  if (lower === "read") return "read";
  if (lower === "write") return "write";
  if (lower === "edit") return "edit";
  if (lower === "subagent") return "subagent";
  if (lower === "models.classify") return "classify";
  if (lower === "models.generateimages") return "image";
  const mapped = verbKindForTool(toolName);
  switch (mapped) {
    case "file":
      return "read";
    case "search":
      return "search";
    case "dir":
      return "dir";
    case "web_fetch":
      return "web_fetch";
    case "web_search":
      return "web_search";
    case "command":
      return "command";
    case "todo":
      return "todo";
    case "mcp":
      return "mcp";
    case "other":
      return "other";
  }
}

function formatRollupBucket(kind: RollupVerbKind, count: number): string {
  const table: Record<RollupVerbKind, [string, string, string]> = {
    read: ["Read", "file", "files"],
    write: ["Wrote", "file", "files"],
    edit: ["Edited", "file", "files"],
    search: ["Searched", "pattern", "patterns"],
    dir: ["Listed", "dir", "dirs"],
    web_fetch: ["Fetched", "website", "websites"],
    web_search: ["Searched", "website", "websites"],
    command: ["Ran", "command", "commands"],
    subagent: ["Ran", "subagent", "subagents"],
    script: ["Ran", "script", "scripts"],
    todo: ["Updated", "todo", "todos"],
    classify: ["Classified", "item", "items"],
    image: ["Generated", "image", "images"],
    mcp: ["Called", "MCP tool", "MCP tools"],
    other: ["Ran", "tool", "tools"],
  };
  const [verb, singular, plural] = table[kind];
  return `${verb} ${count} ${count === 1 ? singular : plural}`;
}

export function summarizeWorkRollup(seg: WorkRollupSegment): WorkRollupSummary {
  let thoughtCount = seg.absorbsProseLeadingThinking ? 1 : 0;
  let customCount = 0;
  let failedCount = 0;
  const buckets: { kind: RollupVerbKind; count: number }[] = [];

  const addBucket = (kind: RollupVerbKind) => {
    const existing = buckets.find((b) => b.kind === kind);
    if (existing) existing.count += 1;
    else buckets.push({ kind, count: 1 });
  };

  for (const item of seg.items) {
    if (item.kind === "thought") {
      thoughtCount += 1;
      continue;
    }
    if (item.kind === "custom") {
      customCount += 1;
      continue;
    }
    if (item.kind === "tool") {
      if (isCodemodeTool(item.toolName)) {
        const calls = extractCodemodeCalls(item.result?.details);
        const toolErr = item.result?.isError === true;
        if (calls.length > 0) {
          let callErrs = 0;
          for (const call of calls) {
            addBucket(rollupVerbKind(call.name));
            if (call.status === "error") callErrs += 1;
          }
          if (callErrs > 0) failedCount += callErrs;
          else if (toolErr) failedCount += 1;
        } else {
          addBucket("script");
          if (toolErr) failedCount += 1;
        }
        continue;
      }

      addBucket(rollupVerbKind(item.toolName));
      if (item.result?.isError === true) {
        failedCount += 1;
      }
    }
  }

  const actionParts = buckets.map((b) => formatRollupBucket(b.kind, b.count));
  if (customCount > 0) {
    actionParts.push(`${customCount} ${customCount === 1 ? "message" : "messages"}`);
  }

  const cappedParts =
    actionParts.length > MAX_DISPLAY_BUCKETS
      ? [
          ...actionParts.slice(0, MAX_DISPLAY_BUCKETS),
          `+${actionParts.length - MAX_DISPLAY_BUCKETS} more`,
        ]
      : actionParts;
  const actionsStr = cappedParts.join(", ");

  let label: string;
  if (thoughtCount > 0 && actionsStr) {
    label = `Thought · ${actionsStr}`;
  } else if (thoughtCount > 0) {
    label = `Thought (${thoughtCount})`;
  } else {
    label = actionsStr || "Steps";
  }

  const durationMs = computeSegmentDurationMs(seg);
  const formattedDur = formatRollupDuration(durationMs);

  return {
    kind: failedCount > 0 ? "group_err" : "group",
    label,
    failedSuffix: failedCount > 0 ? ` · ${failedCount} failed` : undefined,
    durationMs,
    durationSuffix: formattedDur ? ` · ${formattedDur}` : undefined,
  };
}

interface CachedCloserSummary {
  itemsLen: number;
  firstItem: ClassifiedChatChild | undefined;
  lastItem: ClassifiedChatChild | undefined;
  absorbs: boolean;
  proseStartMs: number | undefined;
  proseThinkingEndMs: number | undefined;
  summary: WorkRollupSummary;
}

const closerSummaryCache = new WeakMap<object, CachedCloserSummary>();

function getSegmentSummary(seg: WorkRollupSegment): WorkRollupSummary {
  if (seg._summary) return seg._summary;
  const itemsLen = seg.items.length;
  const firstItem = itemsLen > 0 ? seg.items[0] : undefined;
  const lastItem = itemsLen > 0 ? seg.items[itemsLen - 1] : undefined;
  const hit = closerSummaryCache.get(seg.closerChild);
  if (
    hit &&
    hit.itemsLen === itemsLen &&
    hit.firstItem === firstItem &&
    hit.lastItem === lastItem &&
    hit.absorbs === seg.absorbsProseLeadingThinking &&
    hit.proseStartMs === seg.proseStartMs &&
    hit.proseThinkingEndMs === seg.proseThinkingEndMs
  ) {
    seg._summary = hit.summary;
    return hit.summary;
  }
  const summary = summarizeWorkRollup(seg);
  seg._summary = summary;
  closerSummaryCache.set(seg.closerChild, {
    itemsLen,
    firstItem,
    lastItem,
    absorbs: seg.absorbsProseLeadingThinking,
    proseStartMs: seg.proseStartMs,
    proseThinkingEndMs: seg.proseThinkingEndMs,
    summary,
  });
  return summary;
}

export function rollupFoldId(closerTarget: object): string {
  return `${idForTarget(closerTarget)}:r`;
}

function isRollupModeActive(): boolean {
  const state = getState();
  return state.toolViewMode === "chrome" && !state.globalExpanded;
}

function segmentHasExplicitInnerExpand(seg: WorkRollupSegment): boolean {
  const state = getState();
  for (const item of seg.items) {
    if (item.kind === "thought") {
      if (item.timestamp !== undefined && state.thinkingOverrides.get(item.timestamp) === true) {
        return true;
      }
      continue;
    }
    if (item.kind === "tool" || item.kind === "custom") {
      // Codemode collapses into single-line state once the turn rolls up.
      if (item.kind === "tool" && isCodemodeTool(item.toolName)) {
        continue;
      }
      const ov = getViewOverride(item.child);
      if (ov !== undefined && ov !== "chrome") return true;
      if (item.kind === "tool" && isGroupExpanded(item.child)) return true;
    }
  }
  if (
    seg.absorbsProseLeadingThinking &&
    seg.proseTimestamp !== undefined &&
    state.thinkingOverrides.get(seg.proseTimestamp) === true
  ) {
    return true;
  }
  return false;
}

function ensureRollupSeeded(seg: WorkRollupSegment): boolean {
  if (!isWorkRollupInitialized(seg.closerChild)) {
    markWorkRollupInitialized(seg.closerChild);
    for (const item of seg.items) {
      if (item.kind === "tool" && isCodemodeTool(item.toolName)) {
        clearViewOverride(item.child);
      }
    }
    if (segmentHasExplicitInnerExpand(seg)) {
      setWorkRollupExpanded(seg.closerChild, true);
    }
  }
  return isWorkRollupExpanded(seg.closerChild);
}

function getScanForParent(parent: { children?: unknown[] } | null): WorkRollupScan | undefined {
  if (!parent || !Array.isArray(parent.children) || parent.children.length < 2) {
    return undefined;
  }
  const passCached = (parent as Record<symbol, unknown>)[ROLLUP_PASS_KEY] as
    | WorkRollupScan
    | undefined;
  if (passCached) return passCached;
  return getOrBuildContainerScan(parent);
}

function hasOpenRollupHeaderAbove(node: unknown): boolean {
  if (!node || typeof node !== "object" || !isRollupModeActive()) return false;
  if (!hasAnyExpandOverride()) return false;
  const parent = getParent(node);
  if (!parent || !Array.isArray(parent.children) || parent.children.length < 2) {
    return false;
  }
  // A child at the tail of chatContainer cannot have a closer after it yet.
  const idx = getChildIndex(node);
  if (idx < 0 || idx >= parent.children.length - 1) return false;
  const scan = getScanForParent(parent);
  const seg = scan?.byFirstChild.get(node);
  if (!seg) return false;
  return ensureRollupSeeded(seg);
}

function isProseRollupCollapsed(node: unknown): boolean {
  if (!node || typeof node !== "object" || !isRollupModeActive()) return false;
  const parent = getParent(node);
  const scan = getScanForParent(parent);
  const seg = scan?.byProseChild.get(node);
  if (!seg) return false;
  return !ensureRollupSeeded(seg);
}

export function toggleWorkRollupAt(closerTarget: object): boolean {
  const next = !isWorkRollupExpanded(closerTarget);
  markWorkRollupInitialized(closerTarget);
  setWorkRollupExpanded(closerTarget, next);
  const parent = getParent(closerTarget);
  if (parent && Array.isArray(parent.children)) {
    const scan = getOrBuildContainerScan(parent);
    const seg = scan.byCloserChild.get(closerTarget);
    if (seg) {
      relayoutChild(seg.firstWorkChild);
    }
  }
  return next;
}

interface RollupHeaderCache {
  width: number;
  leadBlank: boolean;
  kind: ChromeKind;
  label: string;
  failedSuffix: string | undefined;
  durationSuffix: string | undefined;
  tuiMode: string;
  clickFoldReady: boolean;
  hovered: boolean;
  themeSample: string;
  lines: string[];
}

type RenderableChild = { render(width: number): string[] };

export async function installWorkRollupPatch(): Promise<() => void> {
  const { theme: rawTheme } = await importInternal<{ theme: unknown }>(
    PI_CODING_AGENT,
    INTERNAL_MODULES.theme,
  );
  const theme = rawTheme as ChromeTheme;

  // Pi 1.6–1.10 resolves mouse targets from plain childLines ({ parts, lines }),
  // Pi 1.11+ uses ChildLines instances ({ entries, height, joined }), and older
  // hosts use mouseLayout. Keep internal cache fields decoupled from host shape.
  const proto = Container.prototype as unknown as {
    childLines?: unknown;
    children?: unknown[];
    mouseLayout?: {
      width: number;
      children: Array<{ component: unknown; height: number }>;
    };
    render: (width: number) => string[];
    handleMouse?: (event: {
      x?: number;
      y?: number;
      screenX?: number;
      screenY?: number;
      width?: number;
      height?: number;
    }) => unknown;
    handleInput?: (data: string) => void;
  };

  const prevRender = proto.render;
  const prevHandleMouse = proto.handleMouse;
  const headerCache = new WeakMap<object, RollupHeaderCache>();
  const onClickCache = new WeakMap<object, () => void>();
  const openHeaderFirstChildren = new Set<object>();

  interface ChatFrameCache {
    modeKey: number;
    toolViewMode: string;
    globalExpanded: boolean;
    tuiMode: string;
    clickFoldReady: boolean;
    viewportHoverActive: boolean;
    inlineHoveredFoldId: string | undefined;
    themeSample: string;
    globalVersion: number;
    timingVersion: number;
    containerVersion: number;
    invalidateVersion: number;
    foldHandlersEpoch: number;
    activeThinkingCount: number;
    scanRevision: number;
    childrenLen: number;
    firstChild: unknown;
    lastChild: unknown;
    width: number;
    slotKeys: unknown[];
    slotLineOffsets: number[];
    children: unknown[];
    parts: Array<readonly string[]>;
    entries: ChildLinesEntry[] | undefined;
    lines: string[];
    childToSlot: Map<unknown, number>;
    dynamicSlots: number[];
    childLines: unknown;
    mouseLayout: {
      width: number;
      children: Array<{ component: unknown; height: number }>;
    };
  }
  const chatFrameCache = new WeakMap<object, ChatFrameCache>();

  const isStaticChatChild = (child: unknown): boolean => {
    if (!child || typeof child !== "object") return true;
    if (Object.hasOwn(child, "render")) return false;
    if (
      child.constructor === Spacer &&
      typeof (child as { lines?: unknown }).lines === "number"
    ) {
      return true;
    }
    if (isUserMessageComponent(child)) return true;
    if (isAssistantMessageComponent(child)) {
      const amc = child as {
        isStreaming?: boolean;
        lastMessage?: { timestamp?: number };
      };
      if (amc.isStreaming) return false;
      const ts = amc.lastMessage?.timestamp;
      if (typeof ts === "number" && getState().activeByTimestamp.has(ts)) return false;
      return true;
    }
    if (isToolNode(child)) {
      const t = child as { isPartial?: boolean; result?: unknown; argsPending?: boolean };
      if (t.argsPending || isToolRunningLike(t)) return false;
      return true;
    }
    if (isCustomChromeComponent(child)) {
      // Expanded custom renderers (e.g. slash subagent results) can pull external live state.
      return !(child as { _expanded?: boolean })._expanded;
    }
    const ctorName = (child as { constructor?: { name?: string } }).constructor?.name;
    if (ctorName === "CompactionSummaryMessageComponent") return true;
    return false;
  };

  const renderChildFast = (child: RenderableChild | undefined, width: number): string[] => {
    if (!child) return EMPTY_LINES as string[];
    if (
      child.constructor === Spacer &&
      typeof (child as unknown as { lines?: unknown }).lines === "number" &&
      !Object.hasOwn(child, "render")
    ) {
      return spacerLinesArray((child as unknown as { lines: number }).lines);
    }
    return child.render(width);
  };

  const dispatchMouseEventLocal = (
    component: unknown,
    event: {
      x?: number;
      y?: number;
      screenX?: number;
      screenY?: number;
      width?: number;
      height?: number;
    },
  ): unknown => {
    const c = component as {
      handleMouse?: (e: unknown) => unknown;
      handleInput?: unknown;
    } | undefined;
    const result = c?.handleMouse?.(event) as
      | ({
          handled?: boolean;
          capture?: boolean;
          focus?: boolean;
          target?: unknown;
          focusTarget?: unknown;
        } & Record<string, unknown>)
      | undefined;
    if (!result) return undefined;
    if ("target" in result) {
      return result.focus && typeof c?.handleInput === "function"
        ? { ...result, focusTarget: component }
        : result;
    }
    if (!result.handled && !result.capture && !result.focus) return undefined;
    return {
      ...result,
      handled: true,
      ...(result.focus ? { focusTarget: component } : {}),
      target: {
        component,
        originX: (event.screenX ?? 0) - (event.x ?? 0),
        originY: (event.screenY ?? 0) - (event.y ?? 0),
        width: event.width ?? 0,
        height: event.height ?? 0,
      },
    };
  };

  setWorkRollupHooks({
    hasOpenRollupHeaderAbove,
    isProseRollupCollapsed,
  });
  getState().workRollupInstalled = true;

  const renderRollupHeaderLines = (
    seg: WorkRollupSegment,
    width: number,
    themeSample: string,
  ): string[] => {
    const id = (seg._foldId ??= rollupFoldId(seg.closerChild));
    let onClick = onClickCache.get(seg.closerChild);
    if (!onClick) {
      const target = seg.closerChild;
      onClick = () => {
        toggleWorkRollupAt(target);
      };
      onClickCache.set(target, onClick);
    }
    registerFoldHandler(id, onClick);

    const summary = getSegmentSummary(seg);
    const state = getState();
    const hovered = isInlineFoldHovered(id);

    const hit = headerCache.get(seg.closerChild);
    if (
      hit &&
      hit.width === width &&
      hit.leadBlank === seg.leadBlank &&
      hit.kind === summary.kind &&
      hit.label === summary.label &&
      hit.failedSuffix === summary.failedSuffix &&
      hit.durationSuffix === summary.durationSuffix &&
      hit.tuiMode === state.tuiMode &&
      hit.clickFoldReady === state.clickFoldReady &&
      hit.hovered === hovered &&
      hit.themeSample === themeSample
    ) {
      return hit.lines;
    }

    const pad = RESPONSE_LEFT_PAD;
    const sp = pad > 0 ? " ".repeat(pad) : "";
    const inner = Math.max(1, width - pad);
    const line =
      sp +
      renderClickableChrome(inner, theme, {
        kind: summary.kind,
        label: summary.label,
        failedSuffix: summary.failedSuffix,
        metaSuffix: summary.durationSuffix,
        hintKind: "tool",
        id,
        onClick,
      });

    const lines = seg.leadBlank ? ["", line] : [line];
    headerCache.set(seg.closerChild, {
      width,
      leadBlank: seg.leadBlank,
      kind: summary.kind,
      label: summary.label,
      failedSuffix: summary.failedSuffix,
      durationSuffix: summary.durationSuffix,
      tuiMode: state.tuiMode,
      clickFoldReady: state.clickFoldReady,
      hovered,
      themeSample,
      lines,
    });
    return lines;
  };

  interface FrameMetaSnapshot {
    toolViewMode: string;
    globalExpanded: boolean;
    tuiMode: string;
    clickFoldReady: boolean;
    viewportHoverActive: boolean;
    inlineHoveredFoldId: string | undefined;
    themeSample: string;
    globalVersion: number;
    timingVersion: number;
    containerVersion: number;
    invalidateVersion: number;
    foldHandlersEpoch: number;
    activeThinkingCount: number;
    scanRevision: number;
    childrenLen: number;
    firstChild: unknown;
    lastChild: unknown;
  }

  const updateFrameMeta = (frame: ChatFrameCache, meta: FrameMetaSnapshot): void => {
    frame.toolViewMode = meta.toolViewMode;
    frame.globalExpanded = meta.globalExpanded;
    frame.tuiMode = meta.tuiMode;
    frame.clickFoldReady = meta.clickFoldReady;
    frame.viewportHoverActive = meta.viewportHoverActive;
    frame.inlineHoveredFoldId = meta.inlineHoveredFoldId;
    frame.themeSample = meta.themeSample;
    frame.globalVersion = meta.globalVersion;
    frame.timingVersion = meta.timingVersion;
    frame.containerVersion = meta.containerVersion;
    frame.invalidateVersion = meta.invalidateVersion;
    frame.foldHandlersEpoch = meta.foldHandlersEpoch;
    frame.activeThinkingCount = meta.activeThinkingCount;
    frame.scanRevision = meta.scanRevision;
    frame.childrenLen = meta.childrenLen;
    frame.firstChild = meta.firstChild;
    frame.lastChild = meta.lastChild;
  };

  const applyDirtySlotsToFrame = (
    container: typeof proto,
    prev: ChatFrameCache,
    width: number,
    slotIndices: number[],
    meta: FrameMetaSnapshot,
  ): string[] => {
    const slotCount = prev.slotKeys.length;
    const prevParts = prev.parts;
    let changedSlots: number[] | undefined;
    let heightsMatch = true;
    let nextParts: Array<readonly string[]> | undefined;

    for (let i = 0; i < slotIndices.length; i++) {
      const s = slotIndices[i]!;
      const child = prev.children[s];
      if (!child || child === NOOP_MOUSE_COMPONENT) continue;
      const curOut = renderChildFast(child as RenderableChild, width);
      const prevOut = prevParts[s]!;
      if (curOut !== prevOut) {
        if (!changedSlots) changedSlots = [];
        changedSlots.push(s);
        if (!nextParts) nextParts = prevParts.slice();
        nextParts[s] = curOut;
        if (curOut.length !== prevOut.length) {
          heightsMatch = false;
        }
      }
    }

    updateFrameMeta(prev, meta);

    if (!changedSlots) {
      container.mouseLayout = prev.mouseLayout;
      if ("childLines" in container) container.childLines = prev.childLines;
      return prev.lines;
    }

    if (heightsMatch) {
      const nextLines = prev.lines.slice();
      const nextEntries = prev.entries ? prev.entries.slice() : undefined;
      for (let c = 0; c < changedSlots.length; c++) {
        const s = changedSlots[c]!;
        const offset = prev.slotLineOffsets[s]!;
        const curOut = nextParts![s]!;
        if (nextEntries) nextEntries[s] = { kind: "lines", lines: curOut };
        for (let j = 0; j < curOut.length; j++) {
          nextLines[offset + j] = curOut[j]!;
        }
      }
      const nextChildLines =
        "childLines" in container
          ? buildChildLinesFromEntries(width, prev.children, nextParts!, nextEntries, nextLines)
          : undefined;
      prev.parts = nextParts!;
      prev.entries = nextEntries;
      prev.lines = nextLines;
      prev.childLines = nextChildLines;
      container.mouseLayout = prev.mouseLayout;
      if ("childLines" in container) container.childLines = nextChildLines;
      return nextLines;
    }

    // Fast tail-growth path: only the last slot changed height (live streaming!).
    if (changedSlots.length === 1 && changedSlots[0] === slotCount - 1) {
      const lastSlot = slotCount - 1;
      const lastOffset = prev.slotLineOffsets[lastSlot]!;
      const tailOut = nextParts![lastSlot]!;
      const nextLines = prev.lines.slice(0, lastOffset);
      for (let j = 0; j < tailOut.length; j++) {
        nextLines.push(tailOut[j]!);
      }
      const nextMouseChildren = prev.mouseLayout.children.slice();
      nextMouseChildren[lastSlot] = {
        component: nextMouseChildren[lastSlot]!.component,
        height: tailOut.length,
      };
      const mouseLayout = { width, children: nextMouseChildren };
      const nextEntries = prev.entries ? prev.entries.slice() : undefined;
      if (nextEntries) nextEntries[lastSlot] = { kind: "lines", lines: tailOut };
      const nextChildLines =
        "childLines" in container
          ? buildChildLinesFromEntries(width, prev.children, nextParts!, nextEntries, nextLines)
          : undefined;
      prev.mouseLayout = mouseLayout;
      prev.parts = nextParts!;
      prev.entries = nextEntries;
      prev.lines = nextLines;
      prev.childLines = nextChildLines;
      container.mouseLayout = mouseLayout;
      if ("childLines" in container) container.childLines = nextChildLines;
      return nextLines;
    }

    // Earlier slot changed height: rebuild offsets & lines from already-cached parts.
    const slotLineOffsets = new Array<number>(slotCount);
    const lines: string[] = [];
    for (let s = 0; s < slotCount; s++) {
      slotLineOffsets[s] = lines.length;
      const out = nextParts![s]!;
      for (let j = 0; j < out.length; j++) {
        lines.push(out[j]!);
      }
    }
    const nextEntries = prev.entries ? prev.entries.slice() : undefined;
    if (nextEntries) {
      for (let c = 0; c < changedSlots.length; c++) {
        const s = changedSlots[c]!;
        nextEntries[s] = { kind: "lines", lines: nextParts![s]! };
      }
    }
    const mouseLayout = {
      width,
      children: prev.children.map((component, idx) => ({
        component,
        height: nextParts![idx]!.length,
      })),
    };
    const nextChildLines =
      "childLines" in container
        ? buildChildLinesFromEntries(width, prev.children, nextParts!, nextEntries, lines)
        : undefined;
    prev.slotLineOffsets = slotLineOffsets;
    prev.mouseLayout = mouseLayout;
    prev.parts = nextParts!;
    prev.entries = nextEntries;
    prev.lines = lines;
    prev.childLines = nextChildLines;
    container.mouseLayout = mouseLayout;
    if ("childLines" in container) container.childLines = nextChildLines;
    return lines;
  };

  const assembleOrReuseFrame = (
    container: typeof proto,
    width: number,
    modeKey: number,
    slotKeys: unknown[],
    slotOutputs: Array<readonly string[]>,
    buildMouseChildren: () => unknown[],
    meta: FrameMetaSnapshot,
  ): string[] => {
    const prev = chatFrameCache.get(container);
    const slotCount = slotOutputs.length;
    if (
      prev &&
      prev.width === width &&
      prev.modeKey === modeKey &&
      prev.slotKeys.length === slotCount
    ) {
      let keysAndHeightsMatch = true;
      const changedSlots: number[] = [];
      for (let s = 0; s < slotCount; s++) {
        if (prev.slotKeys[s] !== slotKeys[s]) {
          keysAndHeightsMatch = false;
          break;
        }
        const curOut = slotOutputs[s]!;
        const prevOut = prev.parts[s]!;
        if (curOut !== prevOut) {
          if (curOut.length !== prevOut.length) {
            keysAndHeightsMatch = false;
            break;
          }
          changedSlots.push(s);
        }
      }

      if (keysAndHeightsMatch) {
        updateFrameMeta(prev, meta);
        if (changedSlots.length === 0) {
          container.mouseLayout = prev.mouseLayout;
          if ("childLines" in container) container.childLines = prev.childLines;
          return prev.lines;
        }
        // Row offsets are unchanged (e.g. moving a hover highlight).
        const nextLines = prev.lines.slice();
        const nextEntries = prev.entries ? prev.entries.slice() : undefined;
        for (let c = 0; c < changedSlots.length; c++) {
          const s = changedSlots[c]!;
          const offset = prev.slotLineOffsets[s]!;
          const curOut = slotOutputs[s]!;
          if (nextEntries) nextEntries[s] = { kind: "lines", lines: curOut };
          for (let j = 0; j < curOut.length; j++) {
            nextLines[offset + j] = curOut[j]!;
          }
        }
        const nextChildLines =
          "childLines" in container
            ? buildChildLinesFromEntries(width, prev.children, slotOutputs, nextEntries, nextLines)
            : undefined;
        prev.parts = slotOutputs;
        prev.entries = nextEntries;
        prev.lines = nextLines;
        prev.childLines = nextChildLines;
        container.mouseLayout = prev.mouseLayout;
        if ("childLines" in container) container.childLines = nextChildLines;
        return nextLines;
      }
    }

    const slotLineOffsets = new Array<number>(slotCount);
    const lines: string[] = [];
    const hasChildLines = "childLines" in container;
    const entries: ChildLinesEntry[] | undefined =
      hasChildLines && getChildLinesFormat() === "entries"
        ? new Array<ChildLinesEntry>(slotCount)
        : undefined;
    for (let s = 0; s < slotCount; s++) {
      slotLineOffsets[s] = lines.length;
      const out = slotOutputs[s]!;
      if (entries) entries[s] = { kind: "lines", lines: out };
      for (let j = 0; j < out.length; j++) {
        lines.push(out[j]!);
      }
    }
    const children = buildMouseChildren();
    const childToSlot = new Map<unknown, number>();
    const dynamicSlots: number[] = [];
    for (let s = 0; s < slotCount; s++) {
      const comp = children[s];
      if (comp && comp !== NOOP_MOUSE_COMPONENT) {
        childToSlot.set(comp, s);
        if (!isStaticChatChild(comp)) {
          dynamicSlots.push(s);
        }
      }
    }
    const mouseLayout = {
      width,
      children: children.map((component, i) => ({ component, height: slotOutputs[i]!.length })),
    };
    const childLines = hasChildLines
      ? buildChildLinesFromEntries(width, children, slotOutputs, entries, lines)
      : undefined;
    container.mouseLayout = mouseLayout;
    if (hasChildLines) container.childLines = childLines;
    chatFrameCache.set(container, {
      modeKey,
      ...meta,
      width,
      slotKeys,
      slotLineOffsets,
      children,
      parts: slotOutputs,
      entries,
      lines,
      childToSlot,
      dynamicSlots,
      childLines,
      mouseLayout,
    });
    return lines;
  };

  proto.render = function (this: typeof proto, width: number): string[] {
    if (
      this.constructor !== Container ||
      !Array.isArray(this.children) ||
      this.children.length < 2
    ) {
      return prevRender.call(this, width);
    }

    if (!isChatContainer(this)) {
      return prevRender.call(this, width);
    }

    const children = this.children;
    const len = children.length;
    const firstChild = children[0];
    const lastChild = children[len - 1];
    const state = getState();
    const rollupActive = isRollupModeActive();
    const curGlobalVer = getChatLayoutVersion();
    const curTimingVer = getTimingVersion();
    const curContainerVer = getContainerVersion(this);
    const curInvalidateVer = getContainerInvalidateVersion(this);
    const curFoldEpoch = getFoldHandlersEpoch();
    const curActiveThinking = state.activeByTimestamp.size;
    const passThemeSample = theme.fg("muted", "m");
    const inlineHoveredFoldId = state.viewportHoverActive ? undefined : state.hoveredFoldId;

    const prev = chatFrameCache.get(this);

    const scanEntry = rollupActive ? getOrBuildContainerScanEntry(this) : undefined;
    const scan = scanEntry?.scan;
    const modeKey = rollupActive && scan && scan.segments.length > 0 ? 1 : 0;
    const scanRevision = scanEntry?.scanRevision ?? 0;

    const meta: FrameMetaSnapshot = {
      toolViewMode: state.toolViewMode,
      globalExpanded: state.globalExpanded,
      tuiMode: state.tuiMode,
      clickFoldReady: state.clickFoldReady,
      viewportHoverActive: state.viewportHoverActive,
      inlineHoveredFoldId,
      themeSample: passThemeSample,
      globalVersion: curGlobalVer,
      timingVersion: curTimingVer,
      containerVersion: curContainerVer,
      invalidateVersion: curInvalidateVer,
      foldHandlersEpoch: curFoldEpoch,
      activeThinkingCount: curActiveThinking,
      scanRevision,
      childrenLen: len,
      firstChild,
      lastChild,
    };

    // O(1) clean-frame & O(dirty) partial-slot fast path:
    // Re-renders ONLY dynamic/mutated slots instead of looping over thousands of frozen turns.
    if (
      prev &&
      prev.width === width &&
      prev.modeKey === modeKey &&
      prev.toolViewMode === state.toolViewMode &&
      prev.globalExpanded === state.globalExpanded &&
      prev.tuiMode === state.tuiMode &&
      prev.clickFoldReady === state.clickFoldReady &&
      prev.viewportHoverActive === state.viewportHoverActive &&
      prev.inlineHoveredFoldId === inlineHoveredFoldId &&
      prev.themeSample === passThemeSample &&
      prev.globalVersion === curGlobalVer &&
      (prev.timingVersion === curTimingVer || modeKey === 0 || scanRevision === prev.scanRevision) &&
      prev.invalidateVersion === curInvalidateVer &&
      prev.foldHandlersEpoch === curFoldEpoch &&
      prev.activeThinkingCount === curActiveThinking &&
      prev.scanRevision === scanRevision &&
      prev.childrenLen === len &&
      prev.firstChild === firstChild &&
      prev.lastChild === lastChild
    ) {
      if (prev.containerVersion === curContainerVer) {
        if (prev.dynamicSlots.length === 0) {
          this.mouseLayout = prev.mouseLayout;
          if ("childLines" in this) this.childLines = prev.childLines;
          return prev.lines;
        }
        if (modeKey === 1) (this as unknown as Record<symbol, unknown>)[ROLLUP_PASS_KEY] = scan;
        try {
          return applyDirtySlotsToFrame(this, prev, width, prev.dynamicSlots, meta);
        } finally {
          if (modeKey === 1) (this as unknown as Record<symbol, unknown>)[ROLLUP_PASS_KEY] = undefined;
        }
      }

      const changes = getContainerChangesSince(this, prev.containerVersion);
      if (changes.kind === "partial" && !changes.hasStructural) {
        const slotSet = new Set<number>(prev.dynamicSlots);
        for (const mutated of changes.mutatedChildren) {
          const slotIdx = prev.childToSlot.get(mutated);
          if (slotIdx !== undefined) {
            slotSet.add(slotIdx);
            if (!isStaticChatChild(mutated) && !prev.dynamicSlots.includes(slotIdx)) {
              prev.dynamicSlots.push(slotIdx);
            }
          }
        }
        // Prune dynamicSlots that have finished streaming/running (already queued in slotSet for final paint).
        for (let d = prev.dynamicSlots.length - 1; d >= 0; d--) {
          const s = prev.dynamicSlots[d]!;
          const comp = prev.children[s];
          if (isStaticChatChild(comp)) {
            prev.dynamicSlots.splice(d, 1);
          }
        }
        const dirtyList = slotSet.size > 0 ? Array.from(slotSet) : [];
        if (dirtyList.length === 0) {
          updateFrameMeta(prev, meta);
          this.mouseLayout = prev.mouseLayout;
          if ("childLines" in this) this.childLines = prev.childLines;
          return prev.lines;
        }
        if (modeKey === 1) (this as unknown as Record<symbol, unknown>)[ROLLUP_PASS_KEY] = scan;
        try {
          return applyDirtySlotsToFrame(this, prev, width, dirtyList, meta);
        } finally {
          if (modeKey === 1) (this as unknown as Record<symbol, unknown>)[ROLLUP_PASS_KEY] = undefined;
        }
      }
    }

    if (!rollupActive) {
      (this as unknown as Record<symbol, unknown>)[ROLLUP_PASS_KEY] = undefined;
      if (openHeaderFirstChildren.size > 0) {
        for (const c of children) {
          if (c && typeof c === "object" && openHeaderFirstChildren.delete(c)) {
            relayoutChild(c);
          }
        }
      }
      const n = children.length;
      const slotKeys = new Array<unknown>(n);
      const slotOutputs = new Array<readonly string[]>(n);
      for (let i = 0; i < n; i++) {
        const child = children[i] as RenderableChild | undefined;
        slotKeys[i] = child;
        slotOutputs[i] = renderChildFast(child, width);
      }
      return assembleOrReuseFrame(this, width, 0, slotKeys, slotOutputs, () => slotKeys, meta);
    }

    if (!scan || scan.segments.length === 0) {
      (this as unknown as Record<symbol, unknown>)[ROLLUP_PASS_KEY] = undefined;
      const n = children.length;
      const slotKeys = new Array<unknown>(n);
      const slotOutputs = new Array<readonly string[]>(n);
      for (let i = 0; i < n; i++) {
        const child = children[i] as RenderableChild | undefined;
        slotKeys[i] = child;
        slotOutputs[i] = renderChildFast(child, width);
      }
      return assembleOrReuseFrame(this, width, 0, slotKeys, slotOutputs, () => slotKeys, meta);
    }

    (this as unknown as Record<symbol, unknown>)[ROLLUP_PASS_KEY] = scan;
    try {
      const slotKeys: unknown[] = [];
      const slotOutputs: Array<readonly string[]> = [];

      let i = 0;
      while (i < children.length) {
        const seg = scan.byStartIndex.get(i);
        if (!seg) {
          const child = children[i] as RenderableChild | undefined;
          if (child && typeof child === "object" && openHeaderFirstChildren.delete(child)) {
            relayoutChild(child);
          }
          const childLines = renderChildFast(child, width);
          slotKeys.push(child);
          slotOutputs.push(childLines);
          i += 1;
          continue;
        }

        const open = ensureRollupSeeded(seg);
        const headerLines = renderRollupHeaderLines(seg, width, passThemeSample);
        // Distinct key per (closerChild, open) so open<->collapsed always invalidates mouseLayout
        slotKeys.push(open ? seg : seg.closerChild);
        slotOutputs.push(headerLines);

        if (!open) {
          openHeaderFirstChildren.delete(seg.firstWorkChild);
          i = seg.endIndex + 1;
          continue;
        }

        if (!openHeaderFirstChildren.has(seg.firstWorkChild)) {
          openHeaderFirstChildren.add(seg.firstWorkChild);
          relayoutChild(seg.firstWorkChild);
        }

        for (let k = seg.startIndex; k <= seg.endIndex; k++) {
          const child = children[k] as RenderableChild | undefined;
          const childLines = renderChildFast(child, width);
          slotKeys.push(child);
          slotOutputs.push(childLines);
        }
        i = seg.endIndex + 1;
      }

      // Refresh meta versions in case ensureRollupSeeded / relayoutChild mutated them during pass.
      meta.globalVersion = getChatLayoutVersion();
      meta.containerVersion = getContainerVersion(this);

      return assembleOrReuseFrame(
        this,
        width,
        1,
        slotKeys,
        slotOutputs,
        () => {
          const mouseChildren: unknown[] = [];
          let cursor = 0;
          while (cursor < children.length) {
            const seg = scan.byStartIndex.get(cursor);
            if (!seg) {
              mouseChildren.push(children[cursor]);
              cursor += 1;
              continue;
            }
            const open = slotKeys[mouseChildren.length] === seg;
            mouseChildren.push(NOOP_MOUSE_COMPONENT);
            if (open) {
              for (let k = seg.startIndex; k <= seg.endIndex; k++) {
                mouseChildren.push(children[k]);
              }
            }
            cursor = seg.endIndex + 1;
          }
          return mouseChildren;
        },
        meta,
      );
    } finally {
      (this as unknown as Record<symbol, unknown>)[ROLLUP_PASS_KEY] = undefined;
    }
  };

  if (typeof prevHandleMouse === "function") {
    proto.handleMouse = function (this: typeof proto, event) {
      const cached = chatFrameCache.get(this);
      if (
        cached &&
        event &&
        typeof event.y === "number" &&
        typeof event.width === "number" &&
        typeof event.height === "number" &&
        cached.width === event.width &&
        this.mouseLayout === cached.mouseLayout &&
        (!("childLines" in this) || this.childLines === cached.childLines)
      ) {
        if (
          event.y < 0 ||
          event.y >= event.height ||
          event.y >= cached.lines.length
        ) {
          return undefined;
        }
        const offsets = cached.slotLineOffsets;
        const n = offsets.length;
        if (n === 0) return undefined;
        let lo = 0;
        let hi = n - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (offsets[mid]! <= event.y) lo = mid;
          else hi = mid - 1;
        }
        const childY = offsets[lo]!;
        const childHeight = cached.parts[lo]!.length;
        if (event.y >= childY && event.y < childY + childHeight) {
          const child = cached.children[lo];
          if (!child || child === NOOP_MOUSE_COMPONENT) return undefined;
          const result = dispatchMouseEventLocal(child, {
            ...event,
            y: event.y - childY,
            height: childHeight,
          }) as ({ focus?: boolean } & Record<string, unknown>) | undefined;
          if (result?.focus && typeof this.handleInput === "function") {
            return { ...result, focusTarget: this };
          }
          return result;
        }
        return undefined;
      }
      return prevHandleMouse.call(this, event);
    };
  }

  return () => {
    proto.render = prevRender;
    if (typeof prevHandleMouse === "function") {
      proto.handleMouse = prevHandleMouse;
    }
    getState().workRollupInstalled = false;
    setWorkRollupHooks(undefined);
  };
}
