/**
 * ThinkingScrollComponent — live 3-line scroll, finished Grok-style title.
 */
import {
  Markdown,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  bodyFg,
  formatChromeLine,
  indentResponseLines,
  RESPONSE_LEFT_PAD,
  safeFg,
  type ChromeTheme,
} from "./chrome.js";
import { getState } from "./state.js";
import { registerFoldHandler, thinkingFoldId } from "./click-fold.js";
import { isInlineFoldHovered, withFoldMarker } from "./fold-body.js";
import {
  renderThinkingChromeLine,
  thinkingIsExpanded,
  toggleThinkingAt,
} from "./thinking-click.js";

export const MAX_VISIBLE_LINES = 3;

export interface ThinkingThemeLike extends ChromeTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

function stripAnsiLocal(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

export class ThinkingScrollComponent {
  private static SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

  private fullText: string;
  private readonly foldId: string;
  private readonly onToggle: () => void;
  private lastRenderedText = "";
  private cachedLines?: string[];
  private cachedWidth?: number;
  private cachedExpanded?: boolean;
  private cachedActive?: boolean;
  private cachedTuiMode?: string;
  private cachedClickFoldReady?: boolean;
  private cachedHovered?: boolean;
  private cachedThemeSample?: string;
  private cachedMarkdownKey?: string;
  private cachedMarkdownLines?: string[];
  private markdown?: Markdown;
  private markdownDimBody?: boolean;

  constructor(
    private theme: ThinkingThemeLike,
    private markdownTheme: unknown,
    private messageTimestamp: number,
    private thinkingBlocks: { text: string; redacted?: boolean }[],
    private transform?: (markdown: string, availableWidth: number) => string,
  ) {
    this.fullText = thinkingBlocks.map((b) => b.text).join("\n");
    this.foldId = thinkingFoldId(messageTimestamp);
    this.onToggle = () => toggleThinkingAt(messageTimestamp);
  }

  setThinkingBlocks(blocks: { text: string; redacted?: boolean }[]): void {
    this.thinkingBlocks = blocks;
    this.fullText = blocks.map((b) => b.text).join("\n");
    // Context (e.g. isStreaming) can change even when source text does not.
    // Keep Markdown's expensive block cache, but re-evaluate derived output.
    this.cachedLines = undefined;
  }

  render(width: number): string[] {
    const state = getState();
    const isExpanded = thinkingIsExpanded(this.messageTimestamp);
    const isActive = state.activeByTimestamp.has(this.messageTimestamp);
    const fullText = this.fullText;
    const pad = RESPONSE_LEFT_PAD;
    const innerWidth = Math.max(1, width - pad);
    const clickActive = state.tuiMode === "fullscreen" && state.clickFoldReady;
    const ownHovered = isInlineFoldHovered(this.foldId);
    const themeSample = safeFg(this.theme, "muted", "m");

    if (
      !isActive &&
      this.cachedLines &&
      this.cachedWidth === width &&
      this.cachedExpanded === isExpanded &&
      this.cachedActive === isActive &&
      this.cachedTuiMode === state.tuiMode &&
      this.cachedClickFoldReady === state.clickFoldReady &&
      this.cachedHovered === ownHovered &&
      this.cachedThemeSample === themeSample &&
      this.lastRenderedText === fullText
    ) {
      if (clickActive) {
        registerFoldHandler(this.foldId, this.onToggle);
      }
      return this.cachedLines;
    }

    this.lastRenderedText = fullText;
    this.cachedWidth = width;
    this.cachedExpanded = isExpanded;
    this.cachedActive = isActive;
    this.cachedTuiMode = state.tuiMode;
    this.cachedClickFoldReady = state.clickFoldReady;
    this.cachedHovered = ownHovered;
    this.cachedThemeSample = themeSample;

    let lines: string[];
    if (isActive) {
      lines = this.buildActive(fullText, innerWidth);
    } else if (isExpanded) {
      lines = this.buildExpanded(fullText, innerWidth);
    } else {
      lines = this.buildFinishedTitle(innerWidth);
    }

    lines = indentResponseLines(lines, pad);
    this.cachedLines = lines;
    return lines;
  }

  /** Finished collapsed: `◆ Thought` (clickable in fullscreen). */
  private buildFinishedTitle(width: number): string[] {
    return [renderThinkingChromeLine(width, this.theme, this.messageTimestamp)];
  }

  private buildActive(fullText: string, width: number): string[] {
    const spinner = ThinkingScrollComponent.SPINNER[
      Math.floor(Date.now() / 100) % ThinkingScrollComponent.SPINNER.length
    ];

    const rendered = this.renderThinkingMarkdown(fullText, width - 2, {
      preserveLineBreaks: true,
      dimBody: true,
    });
    const visible = rendered.slice(-MAX_VISIBLE_LINES);

    const lines: string[] = [];
    const header = formatChromeLine(this.theme, {
      kind: "thinking",
      label: `${spinner} Thinking...`,
    });
    lines.push(truncateToWidth(header, width, ""));

    for (const l of visible) {
      // Body quieter than the Thinking... title
      const dimmed = l.trim() === "" ? "" : bodyFg(stripAnsiLocal(l));
      lines.push(truncateToWidth(dimmed ? `  ${dimmed}` : "", width, ""));
    }

    return lines;
  }

  private buildExpanded(fullText: string, width: number): string[] {
    // Header row + dimmer body (title stays muted diamond chrome)
    const header = renderThinkingChromeLine(
      width,
      this.theme,
      this.messageTimestamp,
    );
    const rendered = this.renderThinkingMarkdown(fullText, width - 2, {
      preserveLineBreaks: true,
      dimBody: true,
    });
    const body = rendered.map((l) => {
      const painted =
        l.trim() === "" ? "" : `  ${bodyFg(stripAnsiLocal(l))}`;
      // Body rows fold this block on press (zero-width OSC 9999 marker),
      // including interior blank lines so hover is one rectangle.
      return withFoldMarker(
        painted,
        thinkingFoldId(this.messageTimestamp),
        width,
      );
    });
    return [header, ...body];
  }

  private thinkingDefaultStyle(dimBody = false) {
    return {
      color: (text: string) =>
        dimBody ? bodyFg(text) : safeFg(this.theme, "thinkingText", text),
      italic: true,
    };
  }

  private renderThinkingMarkdown(
    text: string,
    width: number,
    options?: {
      preserveLineBreaks?: boolean;
      maxSourceChars?: number;
      dimBody?: boolean;
    },
  ): string[] {
    const preserveLineBreaks = options?.preserveLineBreaks ?? false;
    const maxSourceChars = options?.maxSourceChars;
    const dimBody = options?.dimBody ?? false;
    const transformed = this.transform?.(text, Math.max(1, width)) ?? text;
    let source = preserveLineBreaks ? transformed.replace(/\n/g, "  \n") : transformed;
    if (maxSourceChars !== undefined && source.length > maxSourceChars) {
      source = source.slice(0, maxSourceChars);
    }

    const key = `${width}:${preserveLineBreaks ? 1 : 0}:${dimBody ? 1 : 0}:${maxSourceChars ?? ""}:${source}`;
    if (this.cachedMarkdownKey === key && this.cachedMarkdownLines) {
      return this.cachedMarkdownLines;
    }

    if (!this.markdown || this.markdownDimBody !== dimBody) {
      this.markdown = new Markdown(
        source, 0, 0, this.markdownTheme as any, this.thinkingDefaultStyle(dimBody),
      );
      this.markdownDimBody = dimBody;
    } else {
      this.markdown.setText(source);
    }
    const lines = this.markdown.render(Math.max(1, width));
    this.cachedMarkdownKey = key;
    this.cachedMarkdownLines = lines;
    return lines;
  }

  wrapThinkingText(text: string, width: number): string[] {
    const rawLines = text.split("\n");
    const result: string[] = [];

    for (const rawLine of rawLines) {
      if (rawLine.trim() === "") {
        result.push("");
        continue;
      }
      const match = rawLine.match(/^(\s*)(.*)$/);
      const indent = match?.[1] ?? "";
      const content = match?.[2] ?? rawLine;
      const indentWidth = visibleWidth(indent);
      const available = Math.max(10, width - indentWidth);

      if (visibleWidth(content) <= available) {
        result.push(rawLine);
      } else {
        const wrapped = wrapTextWithAnsi(content, available);
        for (const w of wrapped) {
          result.push(indent + w);
        }
      }
    }

    return result;
  }

  invalidate(): void {
    this.markdown?.invalidate();
    this.cachedLines = undefined;
    this.cachedWidth = undefined;
    this.lastRenderedText = "";
    this.cachedTuiMode = undefined;
    this.cachedClickFoldReady = undefined;
    this.cachedHovered = undefined;
    this.cachedThemeSample = undefined;
    this.cachedMarkdownKey = undefined;
    this.cachedMarkdownLines = undefined;
  }
}
