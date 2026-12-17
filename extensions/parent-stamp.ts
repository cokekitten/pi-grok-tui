/**
 * Stamp parent container on children when addChild runs (display-only metadata).
 * Lets Thinking / ToolExecution / CustomMessage / CustomEntry inspect previous
 * chat siblings for Grok spacing, including after /reload where chatContainer
 * may be populated before session_start re-installs patches.
 */
import { Container, Spacer } from "@earendil-works/pi-tui";
import { effectiveToolMode } from "./tool-click.js";
import { getChatLayoutVersion, getState, getToolViewMode } from "./state.js";

const PARENT_KEY = "__piThinkingScrollParent";
const CHILD_INDEX_KEY = Symbol.for("pi-grok-tui.childIndex");
const CONTAINER_META_KEY = Symbol.for("pi-grok-tui.containerMeta");
const CONTAINER_TRACK_KEY = Symbol.for("pi-grok-tui.containerTrack");
const STAMP_GEN_KEY = Symbol.for("pi-grok-tui.stampGen");
export const CUSTOM_CHROME_MARK = "__piCustomChrome";
const ROLLUP_HOOKS_KEY = Symbol.for("pi-grok-tui.rollupHooks");
const MAX_RECENT_MUTATIONS = 32;

interface ContainerStampMeta {
  stampGen: number;
  len: number;
  first: unknown;
  last: unknown;
  hasChatTurn: boolean;
}

export interface ContainerMutationEntry {
  version: number;
  index: number;
  child?: object;
  structural: boolean;
}

interface ContainerTrack {
  version: number;
  invalidateVersion: number;
  fullDirtyVersion: number;
  recent: ContainerMutationEntry[];
  lastCloserVer: number;
  lastCloserGlobalVer: number;
  lastCloserLen: number;
  lastCloserLastChild: unknown;
  lastCloserIndex: number;
}

export type ContainerChanges =
  | { kind: "none" }
  | { kind: "full" }
  | {
      kind: "partial";
      minIndex: number;
      hasStructural: boolean;
      mutatedChildren: Set<object>;
    };

function getContainerTrack(container: object): ContainerTrack {
  const holder = container as Record<symbol, unknown>;
  let track = holder[CONTAINER_TRACK_KEY] as ContainerTrack | undefined;
  if (!track) {
    track = {
      version: 0,
      invalidateVersion: 0,
      fullDirtyVersion: 0,
      recent: [],
      lastCloserVer: -1,
      lastCloserGlobalVer: -1,
      lastCloserLen: -1,
      lastCloserLastChild: undefined,
      lastCloserIndex: -1,
    };
    holder[CONTAINER_TRACK_KEY] = track;
  }
  return track;
}

export function getContainerVersion(container: object | null | undefined): number {
  if (!container || typeof container !== "object") return 0;
  const track = (container as Record<symbol, unknown>)[CONTAINER_TRACK_KEY] as
    | ContainerTrack
    | undefined;
  return track ? track.version : 0;
}

export function getContainerInvalidateVersion(container: object | null | undefined): number {
  if (!container || typeof container !== "object") return 0;
  const track = (container as Record<symbol, unknown>)[CONTAINER_TRACK_KEY] as
    | ContainerTrack
    | undefined;
  return track ? track.invalidateVersion : 0;
}

export function recordContainerMutation(
  container: object | null | undefined,
  index: number,
  child: object | undefined,
  structural: boolean,
): void {
  if (!container || typeof container !== "object") return;
  const track = getContainerTrack(container);
  track.version += 1;
  if (structural && index <= 0) {
    track.fullDirtyVersion = track.version;
    track.recent.length = 0;
    return;
  }
  const safeIdx = index >= 0 ? index : 0;
  track.recent.push({ version: track.version, index: safeIdx, child, structural });
  if (track.recent.length > MAX_RECENT_MUTATIONS) {
    track.recent.shift();
  }
}

export function markNodeMutated(node: unknown): void {
  if (!node || typeof node !== "object") return;
  const parent = getParent(node);
  if (!parent) return;
  const idx = getChildIndex(node);
  recordContainerMutation(parent, idx >= 0 ? idx : 0, node, idx < 0);
}

export function getContainerChangesSince(
  container: object,
  sinceVersion: number,
): ContainerChanges {
  const track = (container as Record<symbol, unknown>)[CONTAINER_TRACK_KEY] as
    | ContainerTrack
    | undefined;
  if (!track) {
    return sinceVersion === 0 ? { kind: "none" } : { kind: "full" };
  }
  if (track.version === sinceVersion) return { kind: "none" };
  if (
    sinceVersion < track.fullDirtyVersion ||
    track.recent.length === 0 ||
    sinceVersion < track.recent[0]!.version - 1
  ) {
    return { kind: "full" };
  }
  let minIndex = Number.POSITIVE_INFINITY;
  let hasStructural = false;
  const mutatedChildren = new Set<object>();
  for (let i = 0; i < track.recent.length; i++) {
    const entry = track.recent[i]!;
    if (entry.version <= sinceVersion) continue;
    if (entry.index < minIndex) minIndex = entry.index;
    if (entry.structural) hasStructural = true;
    else if (entry.child) mutatedChildren.add(entry.child);
  }
  if (minIndex === Number.POSITIVE_INFINITY) return { kind: "none" };
  return { kind: "partial", minIndex, hasStructural, mutatedChildren };
}

function currentStampGen(): number {
  const g = globalThis as Record<symbol, unknown>;
  return typeof g[STAMP_GEN_KEY] === "number" ? g[STAMP_GEN_KEY] : 0;
}

function nextStampGen(): number {
  const g = globalThis as Record<symbol, unknown>;
  const next = currentStampGen() + 1;
  g[STAMP_GEN_KEY] = next;
  return next;
}

export interface WorkRollupHooks {
  hasOpenRollupHeaderAbove(node: unknown): boolean;
  isProseRollupCollapsed(node: unknown): boolean;
}

export function setWorkRollupHooks(hooks: WorkRollupHooks | undefined): void {
  (globalThis as Record<symbol, unknown>)[ROLLUP_HOOKS_KEY] = hooks;
}

export function getWorkRollupHooks(): WorkRollupHooks | undefined {
  if (!getState().workRollupInstalled) return undefined;
  return (globalThis as Record<symbol, unknown>)[ROLLUP_HOOKS_KEY] as
    | WorkRollupHooks
    | undefined;
}

let relayoutDepth = 0;

export function getParent(node: unknown): { children?: unknown[] } | null {
  if (!node || typeof node !== "object") return null;
  const p = (node as Record<string, unknown>)[PARENT_KEY];
  if (p && typeof p === "object") return p as { children?: unknown[] };
  return null;
}

export function getSiblings(node: unknown): unknown[] | null {
  const parent = getParent(node);
  if (!parent || !Array.isArray(parent.children)) return null;
  return parent.children;
}

export function getChildIndex(node: unknown): number {
  if (!node || typeof node !== "object") return -1;
  const siblings = getSiblings(node);
  if (!siblings) return -1;
  const hint = (node as Record<symbol, unknown>)[CHILD_INDEX_KEY];
  if (
    typeof hint === "number" &&
    hint >= 0 &&
    hint < siblings.length &&
    siblings[hint] === node
  ) {
    return hint;
  }
  for (let i = 0; i < siblings.length; i++) {
    const c = siblings[i];
    if (c && typeof c === "object") {
      (c as Record<symbol, unknown>)[CHILD_INDEX_KEY] = i;
    }
  }
  const fresh = (node as Record<symbol, unknown>)[CHILD_INDEX_KEY];
  return typeof fresh === "number" && siblings[fresh] === node ? fresh : -1;
}

export function getPreviousSibling(node: unknown): unknown | null {
  const siblings = getSiblings(node);
  if (!siblings) return null;
  const idx = getChildIndex(node);
  if (idx <= 0) return null;
  return siblings[idx - 1] ?? null;
}

export function getNextSibling(node: unknown): unknown | null {
  const siblings = getSiblings(node);
  if (!siblings) return null;
  const idx = getChildIndex(node);
  if (idx < 0 || idx + 1 >= siblings.length) return null;
  return siblings[idx + 1] ?? null;
}

/** Heuristic: pi UserMessageComponent */
export function isUserMessageComponent(c: unknown): boolean {
  if (!c || typeof c !== "object") return false;
  const o = c as Record<string, unknown>;
  if (typeof o.toolName === "string") return false;
  if (typeof o.updateContent === "function") return false;
  if (typeof o.updateDisplay === "function") return false;
  if (typeof o.rebuild === "function" && (typeof o.text === "string" || "text" in o)) {
    return true;
  }
  const name = (c as { constructor?: { name?: string } }).constructor?.name;
  return name === "UserMessageComponent";
}

/** Heuristic: pi AssistantMessageComponent */
export function isAssistantMessageComponent(c: unknown): boolean {
  if (!c || typeof c !== "object") return false;
  const o = c as Record<string, unknown>;
  if (typeof o.toolName === "string") return false;
  if (typeof o.updateContent === "function" && o.contentContainer != null) return true;
  const name = (c as { constructor?: { name?: string } }).constructor?.name;
  return name === "AssistantMessageComponent";
}

/** Heuristic: CustomMessageComponent or CustomEntryComponent managed by grok-tui */
export function isCustomChromeComponent(c: unknown): boolean {
  if (!c || typeof c !== "object") return false;
  const o = c as Record<string, unknown>;
  if (o[CUSTOM_CHROME_MARK]) return true;
  if (typeof o.rebuild !== "function") return false;
  if ("customRenderer" in o && "message" in o) return true;
  if ("renderer" in o && "entry" in o) return true;
  return false;
}

export function assistantHasProse(c: unknown): boolean {
  if (!isAssistantMessageComponent(c)) return false;
  const msg = (c as { lastMessage?: { content?: Array<{ type?: string; text?: string }> } })
    .lastMessage;
  if (!msg?.content) return false;
  return msg.content.some(
    (b) => b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0,
  );
}

/** Finished assistant turn with no thinking/toolCall/prose that surfaces an error/abort row. */
export function assistantHasFinishedStandaloneError(c: unknown): boolean {
  if (!isAssistantMessageComponent(c)) return false;
  const amc = c as {
    isStreaming?: boolean;
    lastMessage?: {
      stopReason?: string;
      content?: Array<{ type?: string; text?: string; thinking?: string; redacted?: boolean }>;
    };
  };
  if (amc.isStreaming) return false;
  const msg = amc.lastMessage;
  if (
    msg?.stopReason !== "aborted" &&
    msg?.stopReason !== "error" &&
    msg?.stopReason !== "length"
  ) {
    return false;
  }
  const content = Array.isArray(msg?.content) ? msg.content : [];
  const hasProse = content.some(
    (b) => b?.type === "text" && typeof b.text === "string" && b.text.trim().length > 0,
  );
  if (hasProse) return false;
  const hasThinking = content.some(
    (b) =>
      b?.type === "thinking" &&
      !b.redacted &&
      typeof b.thinking === "string" &&
      b.thinking.trim().length > 0,
  );
  const hasToolCalls = content.some((b) => b?.type === "toolCall");
  return !hasThinking && !hasToolCalls;
}

/** Non-prose chat boundary that closes a preceding agent work run (user prompt, /skill, !bash, compaction/branch summary, standalone error). */
export function isNonProseTurnCloserComponent(c: unknown): boolean {
  if (!c || typeof c !== "object") return false;
  if (isUserMessageComponent(c)) return true;
  if (assistantHasFinishedStandaloneError(c)) return true;
  const o = c as Record<string, unknown>;
  if ("skillBlock" in o && o.skillBlock != null) return true;
  if (typeof o.setComplete === "function" && typeof o.appendOutput === "function") {
    return true;
  }
  const name = (c as { constructor?: { name?: string } }).constructor?.name;
  if (
    name === "SkillInvocationMessageComponent" ||
    name === "BashExecutionComponent" ||
    name === "CompactionSummaryMessageComponent" ||
    name === "BranchSummaryMessageComponent"
  ) {
    return true;
  }
  if (o.message && typeof o.message === "object" && !isCustomChromeComponent(c)) {
    const role = (o.message as { role?: unknown }).role;
    if (role === "compactionSummary" || role === "branchSummary") return true;
  }
  return false;
}

/** True for any chat child that marks the completion/termination of a preceding work run. */
export function isChatTurnCloserNode(c: unknown): boolean {
  return assistantHasProse(c) || isNonProseTurnCloserComponent(c);
}

/**
 * True when `node` sits inside a real chat container (containing user/assistant
 * turns) and no turn-closing component (assistant prose, next user prompt, etc.)
 * has appeared after `node` yet — i.e., the agent turn is still executing.
 */
function getLastCloserIndex(parent: { children?: unknown[] }): number {
  const siblings = parent.children;
  if (!Array.isArray(siblings) || siblings.length === 0) return -1;
  const len = siblings.length;
  const last = siblings[len - 1];
  const track = getContainerTrack(parent);
  const gVer = getChatLayoutVersion();
  if (
    track.lastCloserVer === track.version &&
    track.lastCloserGlobalVer === gVer &&
    track.lastCloserLen === len &&
    track.lastCloserLastChild === last
  ) {
    return track.lastCloserIndex;
  }
  let found = -1;
  for (let k = len - 1; k >= 0; k--) {
    if (isChatTurnCloserNode(siblings[k])) {
      found = k;
      break;
    }
  }
  track.lastCloserVer = track.version;
  track.lastCloserGlobalVer = gVer;
  track.lastCloserLen = len;
  track.lastCloserLastChild = last;
  track.lastCloserIndex = found;
  return found;
}

export function isNodeInUnclosedChatTurn(node: unknown): boolean {
  const parent = getParent(node);
  const siblings = parent?.children;
  if (!parent || !Array.isArray(siblings) || siblings.length < 2) return false;
  const idx = getChildIndex(node);
  if (idx < 0) return false;
  const lastCloser = getLastCloserIndex(parent);
  if (lastCloser > idx) return false;
  return isChatContainer(parent);
}

/**
 * Whether a blank line should separate `prev` from the next chrome/content row.
 *
 * Tool / custom chrome (one-line titles): stack tightly with following Thought/tools/custom rows.
 * Expanded bodies: leave one blank before the next block so body text does not stick to ◆/◇.
 */
export function shouldGapAfter(prev: unknown | null): boolean {
  if (!prev) return false;
  if (isUserMessageComponent(prev)) return true;
  if (isAssistantMessageComponent(prev)) return assistantHasProse(prev);
  if (
    prev &&
    typeof prev === "object" &&
    typeof (prev as { toolName?: unknown }).toolName === "string"
  ) {
    const t = prev as { expanded?: boolean; hideComponent?: boolean; toolName: string };
    if (t.hideComponent) return false;
    const mode = effectiveToolMode(t, t.toolName);
    // codemode keeps compact spacing in both collapsed ("chrome") and subcall
    // tree ("truncated") modes; only "full" shows an expanded script/output body.
    if (t.toolName === "codemode") {
      return mode === "full" || Boolean(t.expanded);
    }
    // truncated/full (global or per-tool click override, plus edit/write) show
    // a tool body even when `expanded` is false.
    if (mode !== "chrome") return true;
    if (t.expanded) return true;
    return false;
  }
  if (isCustomChromeComponent(prev)) {
    if (getToolViewMode() !== "chrome") return true;
    return Boolean((prev as { _expanded?: boolean })._expanded);
  }
  return true;
}

/**
 * Whether a compact chrome child should insert a leading blank line.
 * Suppresses the gap when an expanded work-rollup header sits directly above it.
 */
export function shouldGapBefore(self: unknown): boolean {
  const hooks = getWorkRollupHooks();
  if (hooks?.hasOpenRollupHeaderAbove(self)) return false;
  return shouldGapAfter(getPreviousSibling(self));
}

function isRelayoutTarget(child: unknown): boolean {
  if (!child || typeof child !== "object") return false;
  const o = child as Record<string, unknown>;
  // ToolExecutionComponent
  if (typeof o.toolName === "string" && typeof o.updateDisplay === "function") return true;
  // AssistantMessageComponent
  if (typeof o.updateContent === "function" && o.contentContainer != null) return true;
  // CustomMessageComponent / CustomEntryComponent (including pre-/reload instances)
  if (typeof o.__syncCustomLeadSpacer === "function" || isCustomChromeComponent(child)) {
    return true;
  }
  return false;
}

export function relayoutChild(child: unknown): void {
  if (relayoutDepth > 0) return;
  if (!isRelayoutTarget(child)) return;

  const o = child as {
    lastMessage?: unknown;
    updateContent?: (msg: unknown) => void;
    updateDisplay?: () => void;
    __syncCustomLeadSpacer?: () => void;
  };

  relayoutDepth += 1;
  try {
    if (typeof o.__syncCustomLeadSpacer === "function") {
      o.__syncCustomLeadSpacer();
      return;
    }
    if (typeof o.updateContent === "function" && o.lastMessage != null) {
      o.updateContent(o.lastMessage);
      return;
    }
    if (typeof o.updateDisplay === "function") {
      o.updateDisplay();
    }
  } catch {
    // Never let resume rebuild blow up into showExtensionError red flash.
  } finally {
    relayoutDepth -= 1;
  }
}

export function ensureContainerStamped(container: { children?: unknown[] }): void {
  const children = container.children;
  if (!Array.isArray(children)) return;
  const len = children.length;
  const gen = currentStampGen();
  const holder = container as unknown as Record<symbol, unknown>;
  if (len === 0) {
    holder[CONTAINER_META_KEY] = {
      stampGen: gen,
      len: 0,
      first: undefined,
      last: undefined,
      hasChatTurn: false,
    } satisfies ContainerStampMeta;
    return;
  }

  const first = children[0];
  const last = children[len - 1];
  const meta = holder[CONTAINER_META_KEY] as ContainerStampMeta | undefined;
  if (
    meta &&
    meta.stampGen === gen &&
    meta.len === len &&
    meta.first === first &&
    meta.last === last &&
    (!last || typeof last !== "object" || (last as Record<string, unknown>)[PARENT_KEY] === container)
  ) {
    return;
  }

  let hasChatTurn = false;
  let hasUnstampedTarget = false;
  for (let i = 0; i < len; i++) {
    const child = children[i];
    if (!child || typeof child !== "object") continue;
    (child as Record<symbol, unknown>)[CHILD_INDEX_KEY] = i;
    if (!hasChatTurn && (isAssistantMessageComponent(child) || isUserMessageComponent(child))) {
      hasChatTurn = true;
    }
    if (
      !hasUnstampedTarget &&
      (isRelayoutTarget(child) || isChatTurnCloserNode(child)) &&
      (child as Record<string, unknown>)[PARENT_KEY] !== container
    ) {
      hasUnstampedTarget = true;
    }
  }

  const newlyStamped: unknown[] = [];
  if (hasUnstampedTarget) {
    for (let i = 0; i < len; i++) {
      const child = children[i];
      if (
        child &&
        typeof child === "object" &&
        (child as Record<string, unknown>)[PARENT_KEY] !== container
      ) {
        (child as Record<string, unknown>)[PARENT_KEY] = container;
        if (isRelayoutTarget(child)) {
          newlyStamped.push(child);
        }
      }
    }
  }

  holder[CONTAINER_META_KEY] = {
    stampGen: gen,
    len,
    first,
    last,
    hasChatTurn,
  } satisfies ContainerStampMeta;

  if (newlyStamped.length > 0) {
    recordContainerMutation(container, 0, undefined, true);
    for (const child of newlyStamped) {
      relayoutChild(child);
      const next = getNextSibling(child);
      if (next) relayoutChild(next);
    }
  }
}

export function isChatContainer(container: { children?: unknown[] } | null | undefined): boolean {
  if (!container || !Array.isArray(container.children) || container.children.length === 0) {
    return false;
  }
  ensureContainerStamped(container);
  const meta = (container as unknown as Record<symbol, unknown>)[CONTAINER_META_KEY] as
    | ContainerStampMeta
    | undefined;
  if (meta) return meta.hasChatTurn;
  for (const c of container.children) {
    if (isAssistantMessageComponent(c) || isUserMessageComponent(c)) return true;
  }
  return false;
}

export function installParentStamp(): () => void {
  const gen = nextStampGen();
  const proto = Container.prototype as {
    addChild: (this: { children?: unknown[] }, child: unknown) => void;
    removeChild?: (this: { children?: unknown[] }, child: unknown) => void;
    clear?: (this: { children?: unknown[] }) => void;
    render?: (this: { children?: unknown[] }, width: number) => string[];
    invalidate?: (this: { children?: unknown[] }) => void;
  };
  const spacerProto = Spacer.prototype as unknown as {
    setLines?: (this: object, lines: number) => void;
  };
  const originalAddChild = proto.addChild;
  const originalRemoveChild = proto.removeChild;
  const originalClear = proto.clear;
  const originalRender = proto.render;
  const originalInvalidate = proto.invalidate;
  const originalSetLines = spacerProto.setLines;
  let invalidateDepth = 0;

  proto.addChild = function (this: { children?: unknown[] }, child: unknown) {
    if (child && typeof child === "object") {
      (child as Record<string, unknown>)[PARENT_KEY] = this;
    }
    const ret = originalAddChild.call(this, child);
    const children = this.children;
    let appendedIndex = 0;
    if (Array.isArray(children) && child && typeof child === "object") {
      const newLen = children.length;
      appendedIndex = newLen - 1;
      (child as Record<symbol, unknown>)[CHILD_INDEX_KEY] = appendedIndex;
      const holder = this as unknown as Record<symbol, unknown>;
      const meta = holder[CONTAINER_META_KEY] as ContainerStampMeta | undefined;
      if (meta && meta.stampGen === gen && meta.len === newLen - 1) {
        meta.len = newLen;
        meta.first = children[0];
        meta.last = child;
        if (
          !meta.hasChatTurn &&
          (isAssistantMessageComponent(child) || isUserMessageComponent(child))
        ) {
          meta.hasChatTurn = true;
        }
      } else {
        holder[CONTAINER_META_KEY] = undefined;
      }
      recordContainerMutation(this, appendedIndex, child, true);
    } else {
      recordContainerMutation(this, 0, undefined, true);
    }
    // Only top-level assistant/tool/custom — not every Spacer/Text under them.
    relayoutChild(child);
    return ret;
  };

  if (typeof originalRemoveChild === "function") {
    proto.removeChild = function (this: { children?: unknown[] }, child: unknown) {
      (this as unknown as Record<symbol, unknown>)[CONTAINER_META_KEY] = undefined;
      recordContainerMutation(this, 0, undefined, true);
      return originalRemoveChild.call(this, child);
    };
  }

  if (typeof originalClear === "function") {
    proto.clear = function (this: { children?: unknown[] }) {
      (this as unknown as Record<symbol, unknown>)[CONTAINER_META_KEY] = undefined;
      recordContainerMutation(this, 0, undefined, true);
      return originalClear.call(this);
    };
  }

  if (typeof originalRender === "function") {
    proto.render = function (this: { children?: unknown[] }, width: number) {
      ensureContainerStamped(this);
      return originalRender.call(this, width);
    };
  }

  if (typeof originalInvalidate === "function") {
    proto.invalidate = function (this: { children?: unknown[] }) {
      const track = getContainerTrack(this);
      track.invalidateVersion += 1;
      recordContainerMutation(this, 0, undefined, true);
      if (invalidateDepth === 0) {
        markNodeMutated(this);
      }
      invalidateDepth += 1;
      try {
        return originalInvalidate.call(this);
      } finally {
        invalidateDepth -= 1;
      }
    };
  }

  if (typeof originalSetLines === "function") {
    spacerProto.setLines = function (this: object, lines: number) {
      const ret = originalSetLines.call(this, lines);
      markNodeMutated(this);
      return ret;
    };
  }

  return () => {
    proto.addChild = originalAddChild;
    if (typeof originalRemoveChild === "function") {
      proto.removeChild = originalRemoveChild;
    }
    if (typeof originalClear === "function") {
      proto.clear = originalClear;
    }
    if (typeof originalRender === "function") {
      proto.render = originalRender;
    }
    if (typeof originalInvalidate === "function") {
      proto.invalidate = originalInvalidate;
    }
    if (typeof originalSetLines === "function") {
      spacerProto.setLines = originalSetLines;
    }
  };
}
